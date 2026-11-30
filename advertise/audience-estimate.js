// Approximate audience size for the campaign builder's Audience step. Reads the
// weekly configs/adAudienceStats doc (written by squabbit_cloud's
// refreshAdAudienceStats: golfers who opened Squabbit in the last 28 days, by
// country, region name and device language) and sums it against the advertiser's
// targeting. Pure so it can be reasoned about and checked without the page.

import { REGIONS } from '/advertise/regions.js';

// GA reports Irish locations by county, while ad targeting uses the four provinces
// (what IP geolocation resolves to), so counties roll up to their province.
const IRISH_COUNTY_PROVINCE = {
    Galway: 'C', Leitrim: 'C', Mayo: 'C', Roscommon: 'C', Sligo: 'C',
    Carlow: 'L', Dublin: 'L', Kildare: 'L', Kilkenny: 'L', Laois: 'L', Longford: 'L', Louth: 'L',
    Meath: 'L', Offaly: 'L', Westmeath: 'L', Wexford: 'L', Wicklow: 'L',
    Clare: 'M', Cork: 'M', Kerry: 'M', Limerick: 'M', Tipperary: 'M', Waterford: 'M',
    Cavan: 'U', Donegal: 'U', Monaghan: 'U',
};

// Region name as GA reports it -> our country-region key ('US-CA', 'IE-L', ...).
const REGION_KEY_BY_COUNTRY_AND_NAME = new Map(REGIONS.map((r) => [`${r.country}|${r.name}`, r.key]));

function regionKeyFor(countryCode, regionName) {
    if (countryCode === 'IE') {
        const county = String(regionName).replace(/^County\s+/i, '').trim();
        const province = IRISH_COUNTY_PROVINCE[county];
        return province ? `IE-${province}` : null;
    }
    return REGION_KEY_BY_COUNTRY_AND_NAME.get(`${countryCode}|${regionName}`) || null;
}

// Users in one country who match the language list (empty list = every language).
function countryUsers(entry, languages) {
    if (!entry) return 0;
    if (!languages.length) return Number(entry.users) || 0;
    const byLanguage = entry.languages || {};
    return languages.reduce((sum, code) => sum + (Number(byLanguage[code]) || 0), 0);
}

// Share of a country's users who match the language list, used to scale a region.
function languageShare(entry, languages) {
    const total = Number(entry && entry.users) || 0;
    return total > 0 ? countryUsers(entry, languages) / total : 0;
}

/**
 * Estimates the audience for a targeting selection. Countries count in full;
 * states/regions count only when their country isn't already selected (location
 * rules combine with OR). Areas can't be sized from country/region data, so they
 * are left out and flagged. Organizers only / Players only scale the result by the
 * stored organizer share (one global share, so approximate). Returns null when no
 * stats are loaded, otherwise { users, totalUsers, monthlyViews, areasExcluded,
 * onlyAreas, audienceSplitApplied }.
 */
export function estimateAudience(stats, { countries = [], states = [], areas = [], languages = [], audience = 'all' } = {}) {
    if (!stats || !stats.countries || !(Number(stats.totalUsers) > 0)) return null;
    const byCountry = stats.countries;
    const allCountries = Object.keys(byCountry);
    const totalUsers = allCountries.reduce((sum, code) => sum + countryUsers(byCountry[code], []), 0);
    const viewsPerUser = Number(stats.adViewsPerUserPerMonth) || 4;
    const everywhere = countries.length === 0 && states.length === 0 && areas.length === 0;

    let users = 0;
    if (everywhere) {
        users = allCountries.reduce((sum, code) => sum + countryUsers(byCountry[code], languages), 0);
    } else {
        const countrySet = new Set(countries);
        for (const code of countrySet) users += countryUsers(byCountry[code], languages);
        const wantedStates = new Set(states.filter((key) => !countrySet.has(key.split('-')[0])));
        for (const code of new Set([...wantedStates].map((key) => key.split('-')[0]))) {
            const entry = byCountry[code];
            if (!entry) continue;
            let regionUsers = 0;
            for (const [name, count] of Object.entries(entry.regions || {})) {
                if (wantedStates.has(regionKeyFor(code, name))) regionUsers += Number(count) || 0;
            }
            users += regionUsers * languageShare(entry, languages);
        }
    }
    const organizerShare = Number(stats.organizerShare);
    const canSplit = organizerShare > 0 && organizerShare < 1;
    let audienceSplitApplied = false;
    if (canSplit && audience === 'organizers') { users *= organizerShare; audienceSplitApplied = true; }
    if (canSplit && audience === 'players') { users *= 1 - organizerShare; audienceSplitApplied = true; }
    return {
        users: Math.round(users),
        totalUsers,
        monthlyViews: Math.round(users * viewsPerUser),
        areasExcluded: areas.length > 0,
        onlyAreas: areas.length > 0 && countries.length === 0 && states.length === 0,
        audienceSplitApplied,
    };
}

/**
 * Rounds an estimate for display so it never reads as more precise than it is:
 * under 100 -> nearest 10; otherwise two significant figures ("57,000", "480").
 */
export function roundEstimate(n) {
    const value = Number(n) || 0;
    if (value < 100) return String(Math.round(value / 10) * 10);
    const magnitude = 10 ** (Math.floor(Math.log10(value)) - 1);
    return (Math.round(value / magnitude) * magnitude).toLocaleString('en-US');
}

/**
 * A seasonality note worded for the month the stats were taken in, since golf
 * traffic in the US, UK and Canada roughly doubles between winter and summer.
 * `month` is 0-11. Returns '' when unknown.
 */
export function seasonNote(month) {
    if (!Number.isInteger(month)) return '';
    const northernWinter = month >= 10 || month <= 2; // November to March
    return northernWinter
        ? 'These are winter numbers. In the US, UK and Canada they roughly double in summer.'
        : 'These are in-season numbers. In the US, UK and Canada they drop by about half over the winter.';
}
