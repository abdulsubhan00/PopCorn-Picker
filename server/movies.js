const { movies, meta } = require('./db');

const PAGE_SIZE = 24;
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const SORTS = {
  popular: { label: 'Most popular', sort: { popularity: -1 } },
  rating: { label: 'Highest rated', sort: { vote_average: -1, vote_count: -1 }, extra: { vote_count: { $gte: 300 } } },
  newest: { label: 'Newest first', sort: { release_date: -1, popularity: -1 } },
  votes: { label: 'Most voted', sort: { vote_count: -1 } },
};

// Turns ?q=&genres=Action,Comedy&match=all&sort=popular&page=2 into a clean, validated object
function parseParams(query) {
  const genres = String(query.genres || '')
    .split(',').map((g) => g.trim()).filter(Boolean).slice(0, 6);
  const sort = SORTS[query.sort] ? query.sort : 'popular';
  return {
    q: String(query.q || '').trim().slice(0, 100),
    like: parseInt(query.like, 10) || null,
    genres,
    match: query.match === 'any' ? 'any' : 'all',
    sort,
    page: Math.max(1, parseInt(query.page, 10) || 1),
  };
}

function buildFilter(p) {
  const filter = {};
  if (p.genres.length) filter.genres = p.match === 'any' ? { $in: p.genres } : { $all: p.genres };
  Object.assign(filter, SORTS[p.sort].extra || {});
  return filter;
}

const LIGHT = { similar: 0, keywords: 0 };
const brief = (m) => ({ _id: m._id, title: m.title, year: m.year, poster_path: m.poster_path, genres: m.genres });

// Titles that match the search text: exact first, then "starts with", then "contains".
// Within each group the most-voted movie comes first.
async function findAnchors(q, limit = 6) {
  const t = q.trim().toLowerCase();
  if (!t) return [];
  const rx = escapeRegex(t);
  const stages = [{ title_lower: t }, { title_lower: { $regex: '^' + rx } }, { title_lower: { $regex: rx } }];
  const found = [];
  for (const f of stages) {
    if (found.length >= limit) break;
    const docs = await movies()
      .find({ ...f, _id: { $nin: found.map((d) => d._id) } })
      .sort({ vote_count: -1 }).limit(limit - found.length).toArray();
    found.push(...docs);
  }
  return found;
}

// "Movies like X": uses the similar-movie list that ml/build_database.py stored on X
async function similarTo(anchor, alternatives, p) {
  const ids = (anchor.similar || []).map((x) => x.id);
  const filter = { _id: { $in: ids } };
  if (p.genres.length) filter.genres = p.match === 'any' ? { $in: p.genres } : { $all: p.genres };
  const docs = await movies().find(filter, { projection: LIGHT }).toArray();
  const byId = new Map(docs.map((d) => [d._id, d]));
  const ordered = ids.map((id) => byId.get(id)).filter(Boolean);
  const items = ordered.slice((p.page - 1) * PAGE_SIZE, p.page * PAGE_SIZE);
  return {
    mode: 'similar', anchor: brief(anchor), alternatives: alternatives.map(brief),
    items, total: ordered.length, page: p.page, hasMore: p.page * PAGE_SIZE < ordered.length,
  };
}

async function findMovies(p) {
  // 1. ?like=ID  -> movies similar to that exact movie
  if (p.like) {
    const anchor = await movies().findOne({ _id: p.like });
    if (anchor) return similarTo(anchor, [], p);
  }

  // 2. a search text that matches a title -> movies similar to the best title match
  if (p.q) {
    const anchors = await findAnchors(p.q);
    if (anchors.length) return similarTo(anchors[0], anchors.slice(1), p);

    // 3. no title matches (e.g. "superhero"): look for the word in keywords / synopsis
    const rx = { $regex: escapeRegex(p.q), $options: 'i' };
    const filter = { $or: [{ keywords: rx }, { overview: rx }] };
    if (p.genres.length) filter.genres = p.match === 'any' ? { $in: p.genres } : { $all: p.genres };
    const [items, total] = await Promise.all([
      movies().find(filter, { projection: LIGHT }).sort({ vote_count: -1 })
        .skip((p.page - 1) * PAGE_SIZE).limit(PAGE_SIZE).toArray(),
      movies().countDocuments(filter),
    ]);
    return { mode: 'topic', items, total, page: p.page, hasMore: p.page * PAGE_SIZE < total };
  }

  // 4. no search text: browse by genre
  const filter = buildFilter(p);
  const [items, total] = await Promise.all([
    movies().find(filter, { projection: LIGHT })
      .sort(SORTS[p.sort].sort)
      .skip((p.page - 1) * PAGE_SIZE).limit(PAGE_SIZE).toArray(),
    movies().countDocuments(filter),
  ]);
  return { mode: 'browse', items, total, page: p.page, hasMore: p.page * PAGE_SIZE < total };
}

// Autocomplete: titles that start with the text first, then titles that contain it
async function suggest(text) {
  const t = text.trim().toLowerCase();
  if (t.length < 2) return [];
  const projection = { title: 1, year: 1, poster_path: 1, genres: 1 };
  const starts = await movies()
    .find({ title_lower: { $regex: '^' + escapeRegex(t) } }, { projection })
    .sort({ vote_count: -1 }).limit(8).toArray();
  if (starts.length >= 8) return starts;
  const seen = starts.map((m) => m._id);
  const contains = await movies()
    .find({ title_lower: { $regex: escapeRegex(t) }, _id: { $nin: seen } }, { projection })
    .sort({ vote_count: -1 }).limit(8 - starts.length).toArray();
  return starts.concat(contains);
}

async function getMovie(id) {
  return movies().findOne({ _id: id });
}

// Recommendations were pre-computed by ml/build_database.py; here we just look them up.
async function getRecommendations(movie, limit = 12) {
  const ids = (movie.similar || []).map((s) => s.id);
  if (!ids.length) return [];
  const docs = await movies()
    .find({ _id: { $in: ids } }, { projection: { similar: 0, keywords: 0 } }).toArray();
  const byId = new Map(docs.map((d) => [d._id, d]));
  return ids.map((id) => byId.get(id)).filter(Boolean).slice(0, limit);
}

// Rows shown on the homepage
async function getHomeRows() {
  const [popular, topRated, newest] = await Promise.all([
    movies().find({ vote_count: { $gte: 200 } }, { projection: LIGHT }).sort({ popularity: -1 }).limit(14).toArray(),
    movies().find({ vote_count: { $gte: 1000 } }, { projection: LIGHT }).sort({ vote_average: -1, vote_count: -1 }).limit(14).toArray(),
    movies().find({ vote_count: { $gte: 20 } }, { projection: LIGHT }).sort({ release_date: -1 }).limit(14).toArray(),
  ]);
  return { popular, topRated, newest };
}

async function getGenres() {
  const doc = await meta().findOne({ _id: 'genres' });
  return doc ? doc.items : [];
}

async function getMeta() {
  return meta().findOne({ _id: 'genres' });
}

module.exports = { PAGE_SIZE, SORTS, parseParams, findMovies, suggest, getMovie, getRecommendations, getHomeRows, getGenres, getMeta };