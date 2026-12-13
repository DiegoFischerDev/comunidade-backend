import {
  filterAdvertiserContactsForWhatsappShare,
  formatAdvertiserContactsLine,
  stripUrlsForWhatsappJobShare,
  type JobOfferAdvertiserContact,
} from './job-offer-contacts.util';
import { formatJobOfferDetailsUrl } from './job-offer-public-url.util';

/** Limite típico de legenda de imagem no WhatsApp. */
export const JOB_OFFER_WHATSAPP_IMAGE_CAPTION_MAX = 1024;

/**
 * Detecta republicações nossas no grupo destino (evita re-ingerir e reenviar em loop).
 * Casa com o rodapé de `formatJobOfferWhatsappText`.
 */
export function isJobOfferWhatsappRepostText(text: string): boolean {
  const t = (text ?? '').trim();
  if (!t) return false;
  if (/\/ofertas-trabalho\/\d+/i.test(t)) return true;
  if (/mais detalhes\s*:/i.test(t) && /ofertas-trabalho/i.test(t)) return true;
  return false;
}

/** Mensagem padronizada republicada no grupo WhatsApp de destino. */
export function formatJobOfferWhatsappText(
  offer: {
    publicNumber: number;
    jobFunction: string;
    city: string;
    company?: string | null;
    summary: string;
    advertiserContacts: JobOfferAdvertiserContact[] | unknown;
  },
  opts?: { maxLength?: number },
): string {
  const maxLength = Math.max(200, opts?.maxLength ?? 4000);
  const lines: string[] = [];
  const fn = offer.jobFunction.trim();
  const city = offer.city.trim();

  if (fn && city) {
    lines.push(`💼 *${fn}* — ${city}`);
  } else if (fn) {
    lines.push(`💼 *${fn}*`);
  } else if (city) {
    lines.push(`📍 *${city}*`);
  } else {
    lines.push('💼 *Oferta de trabalho*');
  }

  const company = (offer.company ?? '').trim();
  if (company) {
    lines.push(`🏢 ${company}`);
  }

  const contacts = filterAdvertiserContactsForWhatsappShare(
    Array.isArray(offer.advertiserContacts)
      ? (offer.advertiserContacts as JobOfferAdvertiserContact[])
      : [],
  );
  const candidaturas = formatAdvertiserContactsLine(contacts);
  if (candidaturas) {
    lines.push(candidaturas);
  }

  const detailsLine = `Mais detalhes: ${formatJobOfferDetailsUrl(offer.publicNumber)}`;
  const footer = `\n\n${detailsLine}`;
  const header = lines.join('\n');
  let summary = stripUrlsForWhatsappJobShare(offer.summary ?? '');
  const headerBlock = header.length ? `${header}\n\n` : '';
  const maxSummaryLen = maxLength - headerBlock.length - footer.length;
  if (summary && summary.length > maxSummaryLen && maxSummaryLen > 80) {
    summary = `${summary.slice(0, maxSummaryLen - 1).trimEnd()}…`;
  } else if (summary && maxSummaryLen <= 80) {
    summary = '';
  }

  const parts: string[] = [];
  if (header) parts.push(header);
  if (summary) parts.push(summary);
  parts.push(detailsLine);
  return parts.join('\n\n').slice(0, maxLength);
}
