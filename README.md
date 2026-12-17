# Popcorn Picker: movie recommender

Search a movie you like, filter by genre, and get similar movies.
Built around the content-based recommender from `Recommendation_Function.ipynb`.

```
data/      put the downloaded TMDB CSV here
ml/        build_database.py: cleans the CSV, vectorises, finds similar movies, loads MongoDB
server/    Node + Express + EJS web app (pages, search, genre filter, JSON API)
```

## 1. Start MongoDB locally

Either install MongoDB Community Server and start `mongod`, or use Docker:

```
docker compose up -d
```

## 2. Download the latest dataset

Kaggle: **"Full TMDB Movies Dataset 2024 (1M Movies)"** by asaniczka. It is refreshed daily.
Unzip the CSV into `data/` (the file is usually named `TMDB_movie_dataset_v11.csv`).
A free Kaggle login is needed to download.

## 3. Build the database (Python 3.9+)

```
python -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install -r ml/requirements.txt
python ml/build_database.py --csv data/TMDB_movie_dataset_v11.csv
```

This keeps about 30,000 movies (enough votes, plus recent releases with fewer votes),
stores the 24 most similar movies for each one, and creates the indexes and the genre list.
It takes a few minutes. Run it again whenever you download a newer CSV.

Useful options: `--limit 50000`, `--min-votes 30`, `--neighbors 24`, `--mongo-uri ...`, `--db ...`.

## 4. Run the website

```
cd server
npm install
cp .env.example .env               # Windows: copy .env.example .env
npm start
```

Open http://localhost:3000

## How it works

- **Recommender**: overview + tagline + genres + keywords + studios are stemmed and turned into
  TF-IDF vectors; cosine similarity picks the closest movies. Same approach as your notebook,
  with TF-IDF instead of raw counts, which handles a bigger vocabulary better.
- **Why precompute**: a 30,000 x 30,000 similarity matrix is too big to keep in memory, so the
  top matches are saved in each MongoDB document and the web app only looks them up.
- **Search**: type 2+ letters for suggestions with posters (arrow keys + Enter work). Enter on
  plain text searches titles.
- **Genres**: click chips to filter live. With 2+ genres you can choose "has all" or "has any".

## API

| Route | Purpose |
|---|---|
| `GET /api/genres` | all genres with counts |
| `GET /api/suggest?q=inter` | autocomplete |
| `GET /api/movies?q=&genres=Action,Comedy&match=all&sort=popular&page=1` | filtered list |
| `GET /api/movies/:id/recommendations` | similar movies |

## Notes

- The latest TMDB CSV has no cast or director columns, so those are not used. If your CSV has
  `cast` / `director` columns, `build_database.py` will include them automatically.
- Posters load from TMDB's image server, so the browser needs internet access.
