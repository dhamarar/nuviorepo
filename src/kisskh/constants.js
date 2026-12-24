export const MAIN_URL = "https://kisskh.co";
export const TMDB_BASE_URL = "https://api.themoviedb.org/3";
export const TMDB_API_KEY = "8476a7ab80ad76f0936744df0430e67c";

export const HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Referer": "https://kisskh.co/",
    "Accept": "application/json, text/plain, */*"
};

export const SUBTITLE_HEADERS = {
    "User-Agent": HEADERS["User-Agent"],
    "Referer": "https://kisskh.co/",
    "Origin": "https://kisskh.co",
    "Accept": "application/json, text/plain, */*"
};
