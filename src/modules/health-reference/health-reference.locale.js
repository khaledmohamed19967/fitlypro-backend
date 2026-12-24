/**
 * Locale-aware display labels for the health reference catalog.
 * Stable identifiers remain `code`; English labels stay on the stored record.
 * Arabic labels are derived from the seed catalog so translations are not duplicated.
 */

import { HEALTH_REFERENCE_SEED_OPTIONS } from './health-reference.seed-data.js';

export const HEALTH_REFERENCE_DEFAULT_LOCALE = 'en';
export const HEALTH_REFERENCE_SUPPORTED_LOCALES = Object.freeze(['en', 'ar']);

export const healthReferenceTranslationKey = (category, code) =>
    `${category}:${code}`;

const ARABIC_LABELS = Object.freeze(
    Object.fromEntries(
        HEALTH_REFERENCE_SEED_OPTIONS.filter((item) => item.labelAr).map((item) => [
            healthReferenceTranslationKey(item.category, item.code),
            item.labelAr,
        ])
    )
);

export const normalizeHealthReferenceLocale = (value) => {
    if (value == null) return null;
    const raw = String(value).trim().toLowerCase();
    if (!raw) return null;
    const primary = raw.split(/[-_]/)[0];
    return HEALTH_REFERENCE_SUPPORTED_LOCALES.includes(primary) ? primary : null;
};

const parseAcceptLanguage = (header) => {
    if (!header || typeof header !== 'string') return [];

    return header
        .split(',')
        .map((part) => {
            const [tagPart, ...params] = part.trim().split(';');
            const tag = tagPart.trim();
            let quality = 1;
            for (const param of params) {
                const [key, rawValue] = param.trim().split('=');
                if (key === 'q') {
                    const parsed = Number(rawValue);
                    quality = Number.isFinite(parsed) ? parsed : 0;
                }
            }
            return { tag, quality };
        })
        .filter((entry) => entry.tag && entry.quality > 0)
        .sort((left, right) => right.quality - left.quality);
};

/**
 * Resolve catalog locale from the established `language` query convention,
 * then Accept-Language. Unsupported values fall back to English.
 *
 * @param {import('express').Request} req
 */
export const resolveHealthReferenceLocale = (req) => {
    const queryLocale = normalizeHealthReferenceLocale(req?.query?.language);
    if (queryLocale) return queryLocale;

    const header = req?.get?.('accept-language') ?? req?.headers?.['accept-language'];
    for (const entry of parseAcceptLanguage(header)) {
        if (entry.tag === '*') continue;
        const locale = normalizeHealthReferenceLocale(entry.tag);
        if (locale) return locale;
    }

    return HEALTH_REFERENCE_DEFAULT_LOCALE;
};

/**
 * Capture locale before query validators strip unknown fields.
 */
export const attachRequestLocale = (req, _res, next) => {
    req.locale = resolveHealthReferenceLocale(req);
    next();
};

export const getRequestLocale = (req) =>
    req?.locale || resolveHealthReferenceLocale(req);

export const applyLocaleResponseHeaders = (res, locale) => {
    res.set('Vary', 'Accept-Language');
    res.set('Content-Language', locale || HEALTH_REFERENCE_DEFAULT_LOCALE);
};

/**
 * @param {{ category?: string, code?: string, label?: string }} option
 * @param {string} [locale]
 */
export const localizeHealthReferenceLabel = (option, locale = HEALTH_REFERENCE_DEFAULT_LOCALE) => {
    const englishLabel = option?.label ?? '';
    if (normalizeHealthReferenceLocale(locale) !== 'ar') {
        return englishLabel;
    }

    const translated = ARABIC_LABELS[healthReferenceTranslationKey(option?.category, option?.code)];
    return translated || englishLabel;
};

/**
 * Options that have no Arabic catalog translation and will fall back to English.
 * @param {Array<{ category?: string, code?: string, label?: string }>} options
 */
export const findHealthReferenceOptionsMissingArabic = (options = []) =>
    options.filter((option) => {
        const key = healthReferenceTranslationKey(option?.category, option?.code);
        return !ARABIC_LABELS[key];
    });

export const HEALTH_REFERENCE_ARABIC_LABELS = ARABIC_LABELS;
