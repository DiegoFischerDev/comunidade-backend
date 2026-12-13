import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { isBase64, isURL } from 'class-validator';
import {
  sharedOutboundGuard,
  whatsappPeer,
} from '../channels/outbound-guard';
import { PrismaService } from '../prisma/prisma.service';
import { readEvolutionMessageId } from './automated-outbound';
import { buildEvolutionReadMessages } from './mark-as-read';

@Injectable()
export class WhatsAppService {
  private readonly logger = new Logger(WhatsAppService.name);
  private readonly outboundGuard = sharedOutboundGuard;

  constructor(private readonly prisma: PrismaService) {}

  private get base(): string {
    return (process.env.EVOLUTION_API_URL || '').replace(/\/$/, '');
  }
  private get key(): string {
    return process.env.EVOLUTION_API_KEY || '';
  }

  private getAllowedInstances(): string[] {
    const primary = (process.env.EVOLUTION_INSTANCE || 'comunidade').trim();
    const secondary = (process.env.EVOLUTION_INSTANCE_SECONDARY || '').trim();
    const active = (process.env.EVOLUTION_ACTIVE_INSTANCE || '').trim();

    const base = [primary, secondary].filter(
      (v, i, arr) => !!v && arr.indexOf(v) === i,
    );
    if (!base.length) return ['comunidade'];
    if (!active || !base.includes(active)) return base;
    return [active, ...base.filter((v) => v !== active)];
  }

  private get instancesOrdered(): string[] {
    return this.getAllowedInstances();
  }

  private resolveSendInstances(preferredInstance?: string): string[] {
    const allowed = this.getAllowedInstances();
    const failoverRaw = (process.env.EVOLUTION_FAILOVER_ENABLED || '1').trim().toLowerCase();
    const failoverEnabled = !['0', 'false', 'off', 'no'].includes(failoverRaw);
    const p = (preferredInstance || '').trim();
    if (p && allowed.includes(p)) {
      const ordered = [p, ...allowed.filter((v) => v !== p)];
      return failoverEnabled ? ordered : ordered.slice(0, 1);
    }
    return failoverEnabled ? allowed : allowed.slice(0, 1);
  }

  private get failoverEnabled(): boolean {
    const raw = (process.env.EVOLUTION_FAILOVER_ENABLED || '1').trim().toLowerCase();
    return !['0', 'false', 'off', 'no'].includes(raw);
  }

  /**
   * Timeout do fetch (backend → Evolution).
   * Texto/imagem: `EVOLUTION_REQUEST_TIMEOUT_MS` (omissão 180s).
   * Vídeo: `EVOLUTION_VIDEO_REQUEST_TIMEOUT_MS` (omissão 600s) — vídeos longos (~3 min) e proxy lento.
   */
  private evolutionRequestSignal(kind: 'default' | 'video' = 'default'): AbortSignal | undefined {
    const rawDefault = process.env.EVOLUTION_REQUEST_TIMEOUT_MS?.trim();
    const rawVideo = process.env.EVOLUTION_VIDEO_REQUEST_TIMEOUT_MS?.trim();
    const defaultMs =
      kind === 'video'
        ? rawVideo && /^\d+$/.test(rawVideo)
          ? parseInt(rawVideo, 10)
          : 600000
        : rawDefault && /^\d+$/.test(rawDefault)
          ? parseInt(rawDefault, 10)
          : 180000;
    const ms = defaultMs;
    if (!ms || ms <= 0) return undefined;
    try {
      return AbortSignal.timeout(ms);
    } catch {
      return undefined;
    }
  }

  /**
   * Evolution 2.3.x (`sendMessage.controller.ts`) só aceita `media` se `isURL(media)` ou `isBase64(media)`.
   * O `isURL` do class-validator rejeita, entre outros, `http://localhost/...` e `http://servico-docker:porta/...`.
   * Nesses casos obtemos o ficheiro no backend e enviamos base64 (imagens/documentos; vídeos grandes exigem URL público válido).
   */
  private maxBytesForUrlFetchBase64Fallback(): number {
    const raw = process.env.EVOLUTION_SEND_MEDIA_URL_FETCH_MAX_BYTES?.trim();
    if (raw && /^\d+$/.test(raw)) {
      return parseInt(raw, 10);
    }
    return 12 * 1024 * 1024;
  }

  private async evolutionMediaField(params: {
    mediaUrl?: string;
    base64?: string;
    mediaType?: 'image' | 'video' | 'document' | 'audio';
  }): Promise<string> {
    const urlTrim = params.mediaUrl?.trim();
    let mediaPayload =
      urlTrim && (urlTrim.startsWith('https://') || urlTrim.startsWith('http://'))
        ? urlTrim
        : (params.base64 ?? '').trim();
    if (!mediaPayload.length) {
      return '';
    }
    if (isBase64(mediaPayload)) {
      return mediaPayload;
    }
    const isHttp =
      mediaPayload.startsWith('https://') || mediaPayload.startsWith('http://');
    if (!isHttp) {
      return mediaPayload;
    }
    if (isURL(mediaPayload)) {
      return mediaPayload;
    }

    const isVideo = params.mediaType === 'video';
    if (isVideo) {
      throw new Error(
        'sendMedia (vídeo): a URL não passa na validação isURL da Evolution (ex.: localhost ou hostname só interno). ' +
          'Define PUBLIC_API_BASE_URL com o HTTPS público da API, acessível em GET pela Evolution.',
      );
    }

    const maxBytes = this.maxBytesForUrlFetchBase64Fallback();
    const fetchSignal = this.evolutionRequestSignal('default');
    const res = await fetch(mediaPayload, {
      redirect: 'follow',
      ...(fetchSignal ? { signal: fetchSignal } : {}),
    });
    if (!res.ok) {
      throw new Error(
        `sendMedia: falha ao obter a mídia (${res.status}) em ${mediaPayload.slice(0, 160)}`,
      );
    }
    const lenHeader = res.headers.get('content-length');
    if (lenHeader && /^\d+$/.test(lenHeader)) {
      const n = parseInt(lenHeader, 10);
      if (n > maxBytes) {
        throw new Error(
          `sendMedia: ficheiro demasiado grande (${n} bytes, máx. ${maxBytes}). Ajusta EVOLUTION_SEND_MEDIA_URL_FETCH_MAX_BYTES ou usa URL pública.`,
        );
      }
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error(
        `sendMedia: ficheiro demasiado grande (${buf.length} bytes, máx. ${maxBytes}).`,
      );
    }
    this.logger.warn(
      `sendMedia: URL não aceite por isURL na Evolution; a enviar como base64 (${buf.length} bytes).`,
    );
    return buf.toString('base64');
  }

  private normalizeRecipient(value: string): string {
    const raw = (value ?? '').toString().trim();
    if (!raw) return '';
    // Para grupos, a Evolution aceita JID (ex.: 1203630...@g.us)
    if (raw.includes('@')) return raw;
    return raw.replace(/\D/g, '');
  }

  /**
   * Obtém a mídia de uma mensagem em base64 via Evolution (`getBase64FromMediaMessage`).
   * Fallback usado pelo Whatsapp scan quando o webhook não traz o base64 (Webhook Base64 desligado).
   * Tenta a instância indicada e depois as restantes; devolve null se não conseguir.
   */
  async getMediaBase64(
    instance: string | undefined,
    messageId: string,
    opts?: { convertToMp4?: boolean; message?: Record<string, unknown> },
  ): Promise<{ base64: string; mimetype: string; fileName: string } | null> {
    const base = this.base;
    const key = this.key;
    if (!base || !key || !messageId) return null;

    const preferred = (instance || '').trim();
    const all = this.instancesOrdered;
    const attempts =
      preferred && !all.includes(preferred)
        ? [preferred, ...all]
        : preferred
          ? [preferred, ...all.filter((i) => i !== preferred)]
          : all;

    const signal = this.evolutionRequestSignal('default');
    const lookupMessage =
      opts?.message && typeof opts.message === 'object'
        ? opts.message
        : { key: { id: messageId } };
    let lastError = '';
    for (const inst of attempts) {
      try {
        const res = await fetch(
          `${base}/chat/getBase64FromMediaMessage/${encodeURIComponent(inst)}`,
          {
            method: 'POST',
            headers: { apikey: key, 'content-type': 'application/json' },
            body: JSON.stringify({
              message: lookupMessage,
              convertToMp4: opts?.convertToMp4 === true,
            }),
            ...(signal ? { signal } : {}),
          },
        );
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          lastError = `${inst} ${res.status} ${body.slice(0, 180)}`.trim();
          continue;
        }
        const data: unknown = await res.json().catch(() => null);
        const b64 =
          data && typeof data === 'object'
            ? (data as { base64?: unknown }).base64
            : undefined;
        if (typeof b64 === 'string' && b64.length > 0) {
          const obj = data as {
            base64: string;
            mimetype?: unknown;
            fileName?: unknown;
          };
          return {
            base64: obj.base64,
            mimetype: typeof obj.mimetype === 'string' ? obj.mimetype : '',
            fileName: typeof obj.fileName === 'string' ? obj.fileName : '',
          };
        }
        lastError = `${inst} resposta sem base64`;
      } catch (err: unknown) {
        lastError = `${inst} ${err instanceof Error ? err.message : 'erro de rede'}`;
      }
    }
    this.logger.warn(
      `getBase64FromMediaMessage ${messageId}: ${lastError || 'sem resposta'}`,
    );
    return null;
  }

  /**
   * Obtém o nome (subject) de um grupo via Evolution (`GET /group/findGroupInfos`).
   * Tenta a instância indicada e depois as restantes; devolve null se não conseguir.
   */
  async getGroupSubject(
    groupJid: string,
    instance?: string,
  ): Promise<string | null> {
    const base = this.base;
    const key = this.key;
    const jid = (groupJid || '').trim();
    if (!base || !key || !jid) return null;

    const preferred = (instance || '').trim();
    const all = this.instancesOrdered;
    const attempts =
      preferred && !all.includes(preferred)
        ? [preferred, ...all]
        : preferred
          ? [preferred, ...all.filter((i) => i !== preferred)]
          : all;

    const signal = this.evolutionRequestSignal('default');
    for (const inst of attempts) {
      try {
        const res = await fetch(
          `${base}/group/findGroupInfos/${inst}?groupJid=${encodeURIComponent(
            jid,
          )}`,
          {
            method: 'GET',
            headers: { apikey: key },
            ...(signal ? { signal } : {}),
          },
        );
        if (!res.ok) continue;
        const data: unknown = await res.json().catch(() => null);
        const subject =
          data && typeof data === 'object'
            ? (data as { subject?: unknown }).subject
            : undefined;
        if (typeof subject === 'string' && subject.trim().length > 0) {
          return subject.trim();
        }
      } catch {
        // tenta a próxima instância
      }
    }
    return null;
  }

  /** Instância principal (`EVOLUTION_INSTANCE`). */
  getPrimaryInstanceName(): string {
    const primary = (process.env.EVOLUTION_INSTANCE || 'comunidade').trim();
    return primary || 'comunidade';
  }

  private normalizeEvolutionGroupsPayload(data: unknown): unknown[] {
    if (Array.isArray(data)) return data;
    if (data && typeof data === 'object') {
      const o = data as Record<string, unknown>;
      if (Array.isArray(o.groups)) return o.groups;
      if (Array.isArray(o.data)) return o.data;
      if (Array.isArray(o.response)) return o.response;
    }
    return [];
  }

  private parseEvolutionGroupItem(
    item: unknown,
  ): { groupJid: string; title: string } | null {
    if (!item || typeof item !== 'object') return null;
    const o = item as Record<string, unknown>;
    const jidRaw = o.id ?? o.jid ?? o.groupJid;
    if (typeof jidRaw !== 'string' || !/@g\.us$/i.test(jidRaw.trim())) {
      return null;
    }
    const groupJid = jidRaw.trim();
    const subject = o.subject ?? o.name ?? o.subjectName;
    const title =
      typeof subject === 'string' && subject.trim().length > 0
        ? subject.trim()
        : '';
    return { groupJid, title };
  }

  private chatJidShortLabel(jid: string): string {
    const id = jid.replace(/@g\.us$/i, '');
    return id.length > 16 ? `${id.slice(0, 16)}…` : id;
  }

  /**
   * Lista grupos WhatsApp em que a instância participa (`GET /group/fetchAllGroups`).
   * Grupos sem subject na resposta são enriquecidos com `findGroupInfos` (best-effort).
   */
  async fetchInstanceGroups(
    instance?: string,
  ): Promise<{ groupJid: string; title: string }[]> {
    const base = this.base;
    const key = this.key;
    const inst = (instance || this.getPrimaryInstanceName()).trim();
    if (!base || !key || !inst) return [];

    const signal = this.evolutionRequestSignal('default');
    try {
      const res = await fetch(
        `${base}/group/fetchAllGroups/${encodeURIComponent(inst)}?getParticipants=false`,
        {
          method: 'GET',
          headers: { apikey: key },
          ...(signal ? { signal } : {}),
        },
      );
      if (!res.ok) {
        this.logger.warn(
          `fetchAllGroups ${inst} respondeu ${res.status}`,
        );
        return [];
      }
      const data: unknown = await res.json().catch(() => null);
      const raw = this.normalizeEvolutionGroupsPayload(data);
      const parsed: { groupJid: string; title: string }[] = [];
      const seen = new Set<string>();
      for (const item of raw) {
        const g = this.parseEvolutionGroupItem(item);
        if (!g || seen.has(g.groupJid)) continue;
        seen.add(g.groupJid);
        parsed.push(g);
      }

      const missing = parsed.filter((g) => !g.title);
      const enrichBatch = 8;
      for (let i = 0; i < missing.length; i += enrichBatch) {
        const chunk = missing.slice(i, i + enrichBatch);
        await Promise.all(
          chunk.map(async (g) => {
            const subject = await this.getGroupSubject(g.groupJid, inst);
            g.title = subject || this.chatJidShortLabel(g.groupJid);
          }),
        );
      }
      for (const g of parsed) {
        if (!g.title) g.title = this.chatJidShortLabel(g.groupJid);
      }

      return parsed.sort((a, b) =>
        a.title.localeCompare(b.title, 'pt-PT', { sensitivity: 'base' }),
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`fetchAllGroups falhou (${inst}): ${msg}`);
      return [];
    }
  }

  private contactJidFromDigits(digits: string): string {
    const n = digits.replace(/\D/g, '');
    return n ? `${n}@s.whatsapp.net` : '';
  }

  /** Extrai nome visível de respostas Evolution (fetchProfile / findContacts). */
  private pickContactDisplayName(data: unknown, depth = 0): string | null {
    if (!data || typeof data !== 'object' || depth > 4) return null;
    const o = data as Record<string, unknown>;
    const fields = [
      o.name,
      o.pushName,
      o.pushname,
      o.notify,
      o.verifiedName,
      o.displayName,
    ];
    for (const v of fields) {
      if (typeof v === 'string' && v.trim().length > 0) return v.trim();
    }
    const nested = [o.response, o.data, o.contact, o.profile, o.result];
    for (const inner of nested) {
      const name = this.pickContactDisplayName(inner, depth + 1);
      if (name) return name;
    }
    return null;
  }

  private contactMatchesDigits(contact: unknown, digits: string): boolean {
    if (!contact || typeof contact !== 'object') return false;
    const id = (contact as { id?: unknown }).id;
    if (typeof id !== 'string') return false;
    const norm = id.replace(/\D/g, '');
    const want = digits.replace(/\D/g, '');
    return norm === want || norm.endsWith(want) || want.endsWith(norm);
  }

  /** Extrai URL de foto de perfil de respostas Evolution (`fetchProfilePictureUrl`). */
  private pickProfilePictureUrl(data: unknown, depth = 0): string | null {
    if (!data || typeof data !== 'object' || depth > 4) return null;
    const o = data as Record<string, unknown>;
    const fields = [
      o.profilePictureUrl,
      o.profilePicUrl,
      o.picture,
      o.url,
    ];
    for (const v of fields) {
      if (typeof v === 'string' && /^https?:\/\//i.test(v.trim())) {
        return v.trim();
      }
    }
    const nested = [o.response, o.data, o.result, o.profile];
    for (const inner of nested) {
      const url = this.pickProfilePictureUrl(inner, depth + 1);
      if (url) return url;
    }
    return null;
  }

  /**
   * Obtém a URL temporária da foto de perfil via Evolution
   * (`POST /chat/fetchProfilePictureUrl`). Best-effort; null se indisponível.
   * A URL do CDN WhatsApp expira — descarregar e guardar noutro sítio.
   */
  async getContactProfilePictureUrl(
    phoneDigits: string,
    instance?: string,
  ): Promise<string | null> {
    const base = this.base;
    const key = this.key;
    const number = this.normalizeRecipient(phoneDigits);
    if (!base || !key || !number || number.includes('@')) return null;

    const preferred = (instance || '').trim();
    const all = this.instancesOrdered;
    const attempts =
      preferred && !all.includes(preferred)
        ? [preferred, ...all]
        : preferred
          ? [preferred, ...all.filter((i) => i !== preferred)]
          : all;

    const signal = this.evolutionRequestSignal('default');
    const jid = this.contactJidFromDigits(number);

    for (const inst of attempts) {
      for (const payload of [{ number }, ...(jid ? [{ number: jid }] : [])]) {
        try {
          const res = await fetch(`${base}/chat/fetchProfilePictureUrl/${inst}`, {
            method: 'POST',
            headers: { apikey: key, 'content-type': 'application/json' },
            body: JSON.stringify(payload),
            ...(signal ? { signal } : {}),
          });
          if (!res.ok) continue;
          const data: unknown = await res.json().catch(() => null);
          const url = this.pickProfilePictureUrl(data);
          if (url) return url;
        } catch {
          // tenta próxima variante / instância
        }
      }
    }
    return null;
  }

  /**
   * Obtém o nome visível de um contacto via Evolution (`POST /chat/fetchProfile`,
   * com fallback `POST /chat/findContacts`). Best-effort; null se indisponível.
   */
  async getContactDisplayName(
    phoneDigits: string,
    instance?: string,
  ): Promise<string | null> {
    const base = this.base;
    const key = this.key;
    const number = this.normalizeRecipient(phoneDigits);
    if (!base || !key || !number || number.includes('@')) return null;

    const preferred = (instance || '').trim();
    const all = this.instancesOrdered;
    const attempts =
      preferred && !all.includes(preferred)
        ? [preferred, ...all]
        : preferred
          ? [preferred, ...all.filter((i) => i !== preferred)]
          : all;

    const signal = this.evolutionRequestSignal('default');
    const jid = this.contactJidFromDigits(number);

    for (const inst of attempts) {
      try {
        const res = await fetch(`${base}/chat/fetchProfile/${inst}`, {
          method: 'POST',
          headers: { apikey: key, 'content-type': 'application/json' },
          body: JSON.stringify({ number }),
          ...(signal ? { signal } : {}),
        });
        if (res.ok) {
          const data: unknown = await res.json().catch(() => null);
          const name = this.pickContactDisplayName(data);
          if (name) return name;
        }
      } catch {
        // tenta findContacts na mesma instância
      }

      if (!jid) continue;
      try {
        const res = await fetch(`${base}/chat/findContacts/${inst}`, {
          method: 'POST',
          headers: { apikey: key, 'content-type': 'application/json' },
          body: JSON.stringify({ where: { id: jid } }),
          ...(signal ? { signal } : {}),
        });
        if (!res.ok) continue;
        const data: unknown = await res.json().catch(() => null);
        const list = Array.isArray(data)
          ? data
          : data && typeof data === 'object'
            ? ((data as { contacts?: unknown }).contacts ??
              (data as { data?: unknown }).data)
            : null;
        if (Array.isArray(list)) {
          for (const item of list) {
            if (!this.contactMatchesDigits(item, number)) continue;
            const name = this.pickContactDisplayName(item);
            if (name) return name;
          }
        }
        const direct = this.pickContactDisplayName(data);
        if (direct) return direct;
      } catch {
        // tenta a próxima instância
      }
    }
    return null;
  }

  /**
   * Eco de uma mensagem que este processo acabou de enviar.
   * Não conta como o admin a assumir a conversa.
   */
  isAutomatedOutboundEcho(input: {
    digits: string;
    messageId?: string | null;
    text?: string | null;
    hasMedia?: boolean;
  }): boolean {
    return this.outboundGuard.isAutomatedEcho({
      peer: whatsappPeer(input.digits),
      messageId: input.messageId,
      text: input.text,
      hasMedia: input.hasMedia,
    });
  }

  private rememberAutomatedSend(number: string, text: string, media = false): void {
    if (!number) return;
    // Grupos (@g.us): whatsappPeer extrai os dígitos do JID — eco/circuit por grupo.
    const peer = whatsappPeer(number);
    if (text.trim()) this.outboundGuard.rememberText(peer, text);
    if (media) this.outboundGuard.rememberMedia(peer);
  }

  private forgetAutomatedSend(number: string, text: string, media = false): void {
    if (!number) return;
    const peer = whatsappPeer(number);
    if (text.trim()) this.outboundGuard.forgetText(peer, text);
    if (media) this.outboundGuard.forgetMedia(peer);
  }

  private async rememberAutomatedResponse(res: Response): Promise<void> {
    const raw = await res.text().catch(() => '');
    const id = readEvolutionMessageId(raw);
    if (id) this.outboundGuard.rememberMessageId(id);
  }

  async sendText(
    toDigits: string,
    text: string,
    opts?: { requireDelivery?: boolean; preferredInstance?: string },
  ): Promise<void> {
    const requireDelivery = opts?.requireDelivery === true;
    const base = this.base;
    const key = this.key;
    if (!base || !key) {
      const msg =
        'EVOLUTION_API_URL ou EVOLUTION_API_KEY ausentes; WhatsApp não enviado.';
      this.logger.warn(msg);
      if (requireDelivery) throw new Error(msg);
      return;
    }
    const number = this.normalizeRecipient(toDigits);
    if (!number) {
      if (requireDelivery) throw new Error('Destino WhatsApp vazio (number).');
      return;
    }

    const bodyText = (text ?? '').toString();
    if (!bodyText.trim()) {
      const msg = 'sendText: texto vazio; envio bloqueado (anti-loop).';
      this.logger.warn(msg);
      if (requireDelivery) throw new Error(msg);
      return;
    }

    const peer = whatsappPeer(number);
    if (!this.outboundGuard.allowSend(peer)) {
      const msg = `Circuit-breaker anti-loop aberto para WA ${number}; envio bloqueado.`;
      this.logger.warn(msg);
      if (requireDelivery) throw new Error(msg);
      return;
    }

    const attempts = this.resolveSendInstances(opts?.preferredInstance);
    let lastError = '';
    this.rememberAutomatedSend(number, bodyText);
    let delivered = false;

    const reqSignal = this.evolutionRequestSignal();
    try {
      for (let i = 0; i < attempts.length; i++) {
        const instance = attempts[i];
        try {
          const res = await fetch(`${base}/message/sendText/${instance}`, {
            method: 'POST',
            headers: { apikey: key, 'content-type': 'application/json' },
            body: JSON.stringify({ number, text: bodyText }),
            ...(reqSignal ? { signal: reqSignal } : {}),
          });
          if (res.ok) {
            delivered = true;
            await this.rememberAutomatedResponse(res);
            const { tripped, count } =
              this.outboundGuard.recordSuccessfulSend(peer);
            if (tripped) {
              this.logger.error(
                `Circuit-breaker anti-loop WA ${number}: ${count} envios na janela — pausando conversa.`,
              );
              if (!number.includes('@')) {
                await this.pauseConversationForAntiLoop(number);
              }
            }
            if (i > 0) {
              this.logger.warn(
                `sendText entregue via instância de reserva: ${instance}`,
              );
            }
            return;
          }
          const body = await res.text().catch(() => '');
          lastError = `${res.status} ${body}`.trim();
        } catch (err: any) {
          lastError = err?.message ? String(err.message) : 'erro de rede';
        }
      }
      this.logger.warn(`Evolution sendText falhou em todas as instâncias: ${lastError}`);
      if (requireDelivery) {
        throw new Error(lastError || 'Evolution sendText falhou.');
      }
    } finally {
      if (!delivered) this.forgetAutomatedSend(number, bodyText);
    }
  }

  /**
   * Nota de voz (PTT) via Evolution `POST /message/sendWhatsAppAudio/{instance}`.
   * Preferir Ogg Opus; URL pública ou base64.
   */
  async sendWhatsAppAudio(params: {
    to: string;
    mediaUrl?: string;
    base64?: string;
    requireDelivery?: boolean;
    preferredInstance?: string;
  }): Promise<void> {
    const requireDelivery = params.requireDelivery === true;
    const base = this.base;
    const key = this.key;
    if (!base || !key) {
      const msg =
        'EVOLUTION_API_URL ou EVOLUTION_API_KEY ausentes; WhatsApp não enviado.';
      this.logger.warn(msg);
      if (requireDelivery) throw new Error(msg);
      return;
    }

    const number = this.normalizeRecipient(params.to);
    if (!number) {
      if (requireDelivery) throw new Error('Destino WhatsApp vazio (number).');
      return;
    }

    let audioPayload: string;
    try {
      audioPayload = await this.evolutionMediaField({
        mediaUrl: params.mediaUrl,
        base64: params.base64,
        mediaType: 'audio',
      });
    } catch (e: unknown) {
      const msg =
        e instanceof Error ? e.message : 'sendWhatsAppAudio: erro ao preparar áudio.';
      this.logger.warn(msg);
      if (requireDelivery) throw new Error(msg);
      return;
    }
    if (!audioPayload?.length) {
      const msg = 'sendWhatsAppAudio: falta mediaUrl ou base64.';
      this.logger.warn(msg);
      if (requireDelivery) throw new Error(msg);
      return;
    }

    const attempts = this.resolveSendInstances(params.preferredInstance);
    let lastError = '';
    const reqSignal = this.evolutionRequestSignal();
    this.rememberAutomatedSend(number, '', true);
    let delivered = false;

    try {
      for (let i = 0; i < attempts.length; i++) {
        const instance = attempts[i];
        try {
          const res = await fetch(`${base}/message/sendWhatsAppAudio/${instance}`, {
            method: 'POST',
            headers: { apikey: key, 'content-type': 'application/json' },
            body: JSON.stringify({ number, audio: audioPayload }),
            ...(reqSignal ? { signal: reqSignal } : {}),
          });
          if (res.ok) {
            delivered = true;
            await this.rememberAutomatedResponse(res);
            if (i > 0) {
              this.logger.warn(
                `sendWhatsAppAudio entregue via instância de reserva: ${instance}`,
              );
            }
            return;
          }
          const body = await res.text().catch(() => '');
          lastError = `${res.status} ${body}`.trim();
        } catch (err: unknown) {
          lastError =
            err instanceof Error && err.message ? err.message : 'erro de rede';
        }
      }
      this.logger.warn(
        `Evolution sendWhatsAppAudio falhou em todas as instâncias: ${lastError}`,
      );
      if (requireDelivery) {
        throw new Error(lastError || 'Evolution sendWhatsAppAudio falhou.');
      }
    } finally {
      if (!delivered) this.forgetAutomatedSend(number, '', true);
    }
  }

  async sendMedia(params: {
    to: string;
    caption: string;
    /** Obrigatório se `mediaUrl` não for uma URL http(s) válida. */
    base64?: string;
    /**
     * URL pública https (ou http) do ficheiro — Evolution usa isto no JSON em vez de base64
     * (evita 413 no proxy / limite de body da própria API).
     */
    mediaUrl?: string;
    mimeType: string;
    fileName: string;
    mediaType?: 'image' | 'video' | 'document' | 'audio';
    /** Se true, lança erro quando Evolution falhar (ex. grupo de casas). */
    requireDelivery?: boolean;
    preferredInstance?: string;
  }): Promise<void> {
    const requireDelivery = params.requireDelivery === true;
    const base = this.base;
    const key = this.key;
    if (!base || !key) {
      const msg =
        'EVOLUTION_API_URL ou EVOLUTION_API_KEY ausentes; WhatsApp não enviado.';
      this.logger.warn(msg);
      if (requireDelivery) throw new Error(msg);
      return;
    }

    const number = this.normalizeRecipient(params.to);
    if (!number) {
      if (requireDelivery) throw new Error('Destino WhatsApp vazio (number).');
      return;
    }

    const peer = whatsappPeer(number);
    if (!this.outboundGuard.allowSend(peer)) {
      const msg = `Circuit-breaker anti-loop aberto para WA ${number}; envio bloqueado.`;
      this.logger.warn(msg);
      if (requireDelivery) throw new Error(msg);
      return;
    }

    const attempts = this.resolveSendInstances(params.preferredInstance);
    let lastError = '';

    let mediaPayload: string;
    try {
      mediaPayload = await this.evolutionMediaField({
        mediaUrl: params.mediaUrl,
        base64: params.base64,
        mediaType: params.mediaType,
      });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : 'sendMedia: erro ao preparar mídia.';
      this.logger.warn(msg);
      if (requireDelivery) throw new Error(msg);
      return;
    }
    if (!mediaPayload?.length) {
      const msg = 'sendMedia: falta mediaUrl ou base64.';
      this.logger.warn(msg);
      if (requireDelivery) throw new Error(msg);
      return;
    }

    const mediaKind = params.mediaType === 'video' ? 'video' : 'default';
    const mediaSignal = this.evolutionRequestSignal(mediaKind);
    const mediatype =
      params.mediaType === 'video'
        ? 'video'
        : params.mediaType === 'document'
          ? 'document'
          : params.mediaType === 'audio'
            ? 'audio'
            : 'image';
    const caption = params.caption ?? '';
    this.rememberAutomatedSend(number, caption, true);
    let delivered = false;
    try {
      for (let i = 0; i < attempts.length; i++) {
        const instance = attempts[i];
        try {
          const res = await fetch(`${base}/message/sendMedia/${instance}`, {
            method: 'POST',
            headers: { apikey: key, 'content-type': 'application/json' },
            body: JSON.stringify({
              number,
              // Evolution v2.x valida enum em minúsculas: image | document | video | audio
              mediatype,
              mimetype: params.mimeType,
              caption,
              media: mediaPayload,
              fileName: params.fileName,
            }),
            ...(mediaSignal ? { signal: mediaSignal } : {}),
          });
          if (res.ok) {
            delivered = true;
            await this.rememberAutomatedResponse(res);
            const { tripped, count } =
              this.outboundGuard.recordSuccessfulSend(peer);
            if (tripped) {
              this.logger.error(
                `Circuit-breaker anti-loop WA ${number}: ${count} envios na janela (sendMedia).`,
              );
              if (!number.includes('@')) {
                await this.pauseConversationForAntiLoop(number);
              }
            }
            if (i > 0) {
              this.logger.warn(
                `sendMedia entregue via instância de reserva: ${instance}`,
              );
            }
            return;
          }
          const body = await res.text().catch(() => '');
          lastError = `${res.status} ${body}`.trim();
        } catch (err: any) {
          lastError = err?.message ? String(err.message) : 'erro de rede';
        }
      }
      this.logger.warn(`Evolution sendMedia falhou em todas as instâncias: ${lastError}`);
      if (requireDelivery) {
        throw new Error(lastError || 'Evolution sendMedia falhou.');
      }
    } finally {
      if (!delivered) this.forgetAutomatedSend(number, caption, true);
    }
  }

  /**
   * Marca mensagens inbound como lidas na Evolution (`/chat/markMessageAsRead`).
   * Best-effort: nunca lança — falha de read receipt não deve invalidar um reply já enviado.
   * Chamar **depois** de responder (não no receive), para ticks azuis só pós-resposta.
   */
  async markMessagesAsRead(params: {
    toDigits: string;
    messageIds: string[];
    preferredInstance?: string;
  }): Promise<void> {
    const base = this.base;
    const key = this.key;
    if (!base || !key) return;

    const number = this.normalizeRecipient(params.toDigits);
    if (!number || number.includes('@')) return;

    const readMessages = buildEvolutionReadMessages(number, params.messageIds);
    if (!readMessages.length) return;

    const attempts = this.resolveSendInstances(params.preferredInstance);
    const reqSignal = this.evolutionRequestSignal();
    let lastError = '';

    for (let i = 0; i < attempts.length; i++) {
      const instance = attempts[i];
      try {
        const res = await fetch(`${base}/chat/markMessageAsRead/${instance}`, {
          method: 'POST',
          headers: { apikey: key, 'content-type': 'application/json' },
          body: JSON.stringify({ readMessages }),
          ...(reqSignal ? { signal: reqSignal } : {}),
        });
        if (res.ok) {
          if (i > 0) {
            this.logger.warn(
              `markMessageAsRead via instância de reserva: ${instance}`,
            );
          }
          return;
        }
        const body = await res.text().catch(() => '');
        lastError = `${res.status} ${body}`.trim();
      } catch (err: unknown) {
        lastError =
          err instanceof Error && err.message ? err.message : 'erro de rede';
      }
    }

    this.logger.warn(
      `Evolution markMessageAsRead falhou (${number}, ${readMessages.length} msgs): ${lastError}`,
    );
  }

  /** Pausa conversas Joana/chatbot deste WhatsApp quando o circuit anti-loop dispara. */
  private async pauseConversationForAntiLoop(digits: string): Promise<void> {
    const wa = digits.replace(/\D/g, '');
    if (!wa) return;
    try {
      await this.prisma.joanaConversation.updateMany({
        where: { whatsappDigits: wa },
        data: {
          paused: true,
          buffer: [] as unknown as Prisma.InputJsonValue,
          pendingOutbound: null,
          processing: false,
        },
      });
    } catch (err: unknown) {
      this.logger.warn(
        `Anti-loop pause WA ${wa}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}

