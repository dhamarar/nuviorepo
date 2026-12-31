import {
    DEFAULT_DOMAIN,
    CANDIDATE_DOMAINS,
    DEFAULT_API_HOST,
    CANDIDATE_API_HOSTS,
    TMDB_BASE_URL,
    TMDB_API_KEY,
    FALLBACK_SERVERS,
    HEADERS
} from './constants.js';

let cachedDomain = DEFAULT_DOMAIN;
let lastDomainResolvedTime = 0;
const DOMAIN_CACHE_TTL = 3 * 60 * 60 * 1000; // 3 hours

let cachedApiHost = DEFAULT_API_HOST;

export async function resolveDomain(force = false) {
    const now = Date.now();
    if (!force && lastDomainResolvedTime > 0 && (now - lastDomainResolvedTime) < DOMAIN_CACHE_TTL) {
        return cachedDomain;
    }

    const candidates = [cachedDomain, ...CANDIDATE_DOMAINS.filter(d => d !== cachedDomain)];
    for (const candidate of candidates) {
        try {
            // No AbortController/timeout here: the Nuvio sandbox has no timers, so
            // `setTimeout(() => controller.abort(), …)` threw and this whole block
            // fell through to the catch — every domain probe silently failed and the
            // provider always used its default domain.
            const res = await fetch(candidate, {
                headers: { "User-Agent": HEADERS["User-Agent"] }
            });
            if (res.ok || (res.status >= 200 && res.status < 400)) {
                cachedDomain = candidate.replace(/\/+$/, '');
                lastDomainResolvedTime = now;
                return cachedDomain;
            }
        } catch (e) {}
    }

    return cachedDomain || DEFAULT_DOMAIN;
}

export async function getActiveServers(domain = DEFAULT_DOMAIN) {
    const cleanDomain = domain.replace(/\/+$/, '');
    const apiHosts = [cachedApiHost, ...CANDIDATE_API_HOSTS.filter(h => h !== cachedApiHost)];

    for (const host of apiHosts) {
        try {
            // See the note in resolveDomain — no timers exist in the sandbox.
            const res = await fetch(`${host}/servers`, {
                headers: {
                    "Origin": cleanDomain,
                    "Referer": `${cleanDomain}/`,
                    "User-Agent": HEADERS["User-Agent"]
                }
            });

            if (res.ok) {
                const json = await res.json();
                const arr = json.servers;
                if (Array.isArray(arr) && arr.length > 0) {
                    cachedApiHost = host;
                    const validServers = [];
                    const seen = new Set();
                    for (const s of arr) {
                        const name = (s.name || "").trim();
                        const status = (s.status || "").toLowerCase().trim();
                        if (name && (status === "" || status === "ok")) {
                            validServers.push(name);
                            seen.add(name.toLowerCase());
                        }
                    }
                    if (validServers.length > 0) return { host: cachedApiHost, servers: validServers };
                }
            }
        } catch (e) {}
    }

    return { host: cachedApiHost, servers: [...FALLBACK_SERVERS] };
}

export async function getTmdbDetails(tmdbId, mediaType = "movie") {
    try {
        const type = mediaType === "tv" || mediaType === "series" ? "tv" : "movie";
        const url = `${TMDB_BASE_URL}/${type}/${tmdbId}?api_key=${TMDB_API_KEY}&append_to_response=external_ids`;
        const res = await fetch(url, {
            headers: {
                "Accept": "application/json",
                "User-Agent": HEADERS["User-Agent"]
            }
        });
        if (!res.ok) return null;

        const data = await res.json();
        const title = type === "tv" ? (data.name || data.original_name) : (data.title || data.original_title);
        const date = type === "tv" ? data.first_air_date : data.release_date;
        const year = date ? date.split("-")[0] : "";
        const imdbId = data.external_ids?.imdb_id || "";

        return { title, year, imdbId };
    } catch (e) {
        console.warn("[Cinejoy-TV] TMDB metadata fetch error:", e.message);
        return null;
    }
}

export async function resolveTmdbId(imdbId, mediaType = "movie") {
    const cleanImdb = String(imdbId || "").trim();
    if (!/^tt\d+$/i.test(cleanImdb)) return null;

    try {
        const type = mediaType === "tv" || mediaType === "series" ? "tv" : "movie";
        const url = `${TMDB_BASE_URL}/find/${encodeURIComponent(cleanImdb)}?api_key=${TMDB_API_KEY}&external_source=imdb_id`;
        const res = await fetch(url, {
            headers: {
                "Accept": "application/json",
                "User-Agent": HEADERS["User-Agent"]
            }
        });
        if (!res.ok) return null;

        const data = await res.json();
        const tvHit = Array.isArray(data.tv_results) && data.tv_results[0]?.id;
        const movieHit = Array.isArray(data.movie_results) && data.movie_results[0]?.id;
        const epShowHit = Array.isArray(data.tv_episode_results) && data.tv_episode_results[0]?.show_id;

        const resolved = type === "tv"
            ? (tvHit || epShowHit || movieHit)
            : (movieHit || tvHit || epShowHit);

        return resolved ? String(resolved) : null;
    } catch (e) {
        console.warn("[Cinejoy-TV] IMDb-to-TMDB conversion error:", e.message);
        return null;
    }
}
