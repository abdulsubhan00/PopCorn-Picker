require('dotenv').config();
const path = require('path');
const express = require('express');
const db = require('./db');
const M = require('./movies');

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.static(path.join(__dirname, 'public')));

// helpers available in every template
const IMG = 'https://image.tmdb.org/t/p';
app.locals.poster = (p, size = 'w342') => (p ? `${IMG}/${size}${p}` : null);
app.locals.backdrop = (p, size = 'w1280') => (p ? `${IMG}/${size}${p}` : null);
app.locals.runtime = (m) => (m ? `${Math.floor(m / 60)}h ${m % 60}m` : null);

const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

// ---------- pages ----------
// Homepage
app.get('/', wrap(async (req, res) => {
  // old links like /?q=Spider-Man still work: send them to the search page
  const query = req.originalUrl.split('?')[1];
  if (query) return res.redirect('/search?' + query);
  const [rows, genres, meta] = await Promise.all([M.getHomeRows(), M.getGenres(), M.getMeta()]);
  res.render('home', { ...rows, genres, total: meta ? meta.movie_count : 0 });
}));

// Search / genre results ("Movies like X")
app.get('/search', wrap(async (req, res) => {
  const params = M.parseParams(req.query);
  const [result, genres] = await Promise.all([M.findMovies(params), M.getGenres()]);
  res.render('index', { anchor: null, alternatives: [], ...result, params, genres, sorts: M.SORTS });
}));

app.get('/movie/:id', wrap(async (req, res) => {
  const movie = await M.getMovie(parseInt(req.params.id, 10));
  if (!movie) return res.status(404).render('404');
  const recommendations = await M.getRecommendations(movie, 12);
  res.render('movie', { movie, recommendations });
}));

// ---------- JSON / fragment API ----------
app.get('/api/genres', wrap(async (req, res) => res.json(await M.getGenres())));

app.get('/api/suggest', wrap(async (req, res) => {
  const items = await M.suggest(String(req.query.q || ''));
  res.json(items.map((m) => ({ id: m._id, title: m.title, year: m.year, genres: m.genres.slice(0, 2), poster: req.app.locals.poster(m.poster_path, 'w92') })));
}));

app.get('/api/movies', wrap(async (req, res) => {
  res.json(await M.findMovies(M.parseParams(req.query)));
}));

app.get('/api/movies/:id/recommendations', wrap(async (req, res) => {
  const movie = await M.getMovie(parseInt(req.params.id, 10));
  if (!movie) return res.status(404).json({ error: 'Movie not found' });
  res.json({ movie: { id: movie._id, title: movie.title }, recommendations: await M.getRecommendations(movie, 24) });
}));

// HTML for the next batch of cards, used by "Load more" and the live genre filter
app.get('/api/cards', wrap(async (req, res, next) => {
  const params = M.parseParams(req.query);
  const result = await M.findMovies(params);
  res.render('partials/cards', { items: result.items }, (err, html) => {
    if (err) return next(err);
    res.json({ html, total: result.total, page: result.page, hasMore: result.hasMore, mode: result.mode, anchorTitle: result.anchor ? result.anchor.title : null });
  });
}));

app.use((req, res) => res.status(404).render('404'));
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).render('error', { message: 'Something went wrong while loading movies.' });
});

const port = process.env.PORT || 3000;
db.connect()
  .then(() => app.listen(port, () => console.log(`Movie recommender running at http://localhost:${port}`)))
  .catch((err) => {
    console.error('Could not connect to MongoDB:', err.message);
    console.error('Is mongod running? Check MONGO_URI in server/.env');
    process.exit(1);
  });