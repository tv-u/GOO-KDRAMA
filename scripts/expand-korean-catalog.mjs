import fs from 'node:fs';

const API_KEY = process.env.TMDB_API_KEY;
const BASE = 'https://api.themoviedb.org/3';
const FILE = 'src/data/dramas.json';
const TARGET = 900;

if (!API_KEY) throw new Error('TMDB_API_KEY missing');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function getJson(url) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(25000) });
      if (response.status === 429 || response.status >= 500) {
        await sleep(1500 * (attempt + 1));
        continue;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } catch (error) {
      if (attempt === 4) throw error;
      await sleep(1200 * (attempt + 1));
    }
  }
  throw new Error('TMDB request failed');
}

function slugify(value) {
  return String(value || '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

const dramas = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const existingIds = new Set(
  dramas.filter(d => d.tmdbId).map(d => Number(d.tmdbId))
);
const usedSlugs = new Set(dramas.map(d => d.slug));
const candidates = new Map();

console.log(`Existing catalog: ${dramas.length}`);
console.log('Discovering Korean TV dramas from 50 TMDB pages...');

for (let page = 1; page <= 50; page++) {
  const url = `${BASE}/discover/tv?api_key=${API_KEY}&with_origin_country=KR&with_original_language=ko&sort_by=popularity.desc&page=${page}`;
  const data = await getJson(url);

  for (const item of data.results || []) {
    if (
      item.id &&
      item.poster_path &&
      item.original_language === 'ko' &&
      (item.origin_country || []).includes('KR') &&
      !existingIds.has(Number(item.id))
    ) {
      candidates.set(Number(item.id), item);
    }
  }

  console.log(`TMDB page ${page}/50 | candidates: ${candidates.size}`);
  if (page >= Number(data.total_pages || 50)) break;
  await sleep(150);
}

console.log(`Unique new Korean candidates: ${candidates.size}`);

const additions = [];
const candidateList = [...candidates.values()];

for (let i = 0; i < candidateList.length && dramas.length + additions.length < TARGET; i += 4) {
  const batch = candidateList.slice(i, i + 4);

  const results = await Promise.all(batch.map(async item => {
    try {
      const detail = await getJson(
        `${BASE}/tv/${item.id}?api_key=${API_KEY}&append_to_response=credits,external_ids,videos`
      );

      const title = detail.name || detail.original_name || item.name;
      if (!title || !detail.poster_path) return null;

      const date = detail.first_air_date || item.first_air_date || '';
      const year = Number.parseInt(date.slice(0, 4), 10) || 0;
      const slugBase = slugify(title);
      if (!slugBase) return null;

      const genres = (detail.genres || []).map(g => g.name).filter(Boolean).slice(0, 6);
      const seasons = (detail.seasons || [])
        .filter(s => Number(s.season_number) > 0 && Number(s.episode_count) > 0)
        .map(s => ({
          seasonNumber: Number(s.season_number),
          name: s.name || `Season ${s.season_number}`,
          episodeCount: Number(s.episode_count) || 1,
          airDate: s.air_date || undefined,
          poster: s.poster_path
            ? `https://image.tmdb.org/t/p/w342${s.poster_path}`
            : undefined
        }));

      const cast = (detail.credits?.cast || []).slice(0, 8).map(actor => ({
        id: actor.id,
        slug: `${actor.id}-${slugify(actor.name || 'actor')}`,
        name: actor.name || 'Cast Member',
        character: actor.character || 'Main Role',
        profilePath: actor.profile_path
          ? `https://image.tmdb.org/t/p/w342${actor.profile_path}`
          : '',
        popularity: actor.popularity || 0
      }));

      const trailer = (detail.videos?.results || [])
        .find(v => v.site === 'YouTube' && v.key);

      const status = detail.status === 'Returning Series' ||
        detail.status === 'In Production'
        ? 'Ongoing'
        : detail.status === 'Planned' || detail.status === 'Pilot'
          ? 'Upcoming'
          : 'Completed';

      return {
        id: slugBase,
        slug: slugBase,
        tmdbId: Number(detail.id),
        imdbId: detail.external_ids?.imdb_id || undefined,
        tvdbId: detail.external_ids?.tvdb_id
          ? Number(detail.external_ids.tvdb_id)
          : undefined,
        youtubeKey: trailer?.key || undefined,
        title,
        hindiTitle: title,
        country: 'Korean',
        year,
        rating: Number((detail.vote_average || 0).toFixed(1)),
        views: `${Math.max(1, Math.round((detail.popularity || 1) * 1.4))}K`,
        duration: `${detail.episode_run_time?.[0] || 45} min`,
        totalEpisodes: Math.max(1, Number(detail.number_of_episodes) || 16),
        genres: genres.length ? genres : ['Drama'],
        overview: detail.overview || `${title} Korean television series.`,
        poster: `https://image.tmdb.org/t/p/w500${detail.poster_path}`,
        backdrop: detail.backdrop_path
          ? `https://image.tmdb.org/t/p/original${detail.backdrop_path}`
          : `https://image.tmdb.org/t/p/w500${detail.poster_path}`,
        status,
        type: 'tv',
        language: 'Korean',
        hindiOnly: false,
        latestEpisode: Math.max(1, Number(detail.number_of_episodes) || 16),
        seasons,
        cast,
        updatedAt: new Date().toISOString()
      };
    } catch (error) {
      console.log(`Skipped ${item.id}: ${error.message}`);
      return null;
    }
  }));

  for (const record of results) {
    if (!record || additions.length + dramas.length >= TARGET) continue;
    if (existingIds.has(record.tmdbId)) continue;

    if (usedSlugs.has(record.slug)) {
      record.slug = `${record.slug}-${record.tmdbId}`;
      record.id = record.slug;
    }

    if (usedSlugs.has(record.slug)) continue;

    usedSlugs.add(record.slug);
    existingIds.add(record.tmdbId);
    additions.push(record);
  }

  console.log(`Processed ${Math.min(i + 4, candidateList.length)}/${candidateList.length} | total ${dramas.length + additions.length}/${TARGET}`);
  await sleep(250);
}

if (dramas.length + additions.length < TARGET) {
  throw new Error(
    `Only ${dramas.length + additions.length} unique titles found. No incomplete catalog was saved or pushed.`
  );
}

const merged = [...dramas, ...additions];
fs.writeFileSync(FILE, JSON.stringify(merged, null, 2) + '\n');

console.log('======================================');
console.log(`Existing titles: ${dramas.length}`);
console.log(`New Korean dramas: ${additions.length}`);
console.log(`FINAL CATALOG: ${merged.length}`);
console.log(`PAGES AT 18 ITEMS: ${Math.ceil(merged.length / 18)}`);
console.log('Hindi audio is not falsely claimed for newly imported titles.');
console.log('======================================');
