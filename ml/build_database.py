"""
Builds the movie database for the recommender.

Same idea as Recommendation_Function.ipynb (content-based: overview + genres +
keywords -> vectors -> cosine similarity), but:
  * works on the latest TMDB dump (hundreds of thousands of movies)
  * keeps only movies that are worth recommending (enough votes / recent releases)
  * pre-computes the top-N most similar movies for each movie and stores them in
    MongoDB, so the web app never has to hold a similarity matrix in memory.

Usage:
    python build_database.py --csv ../data/TMDB_movie_dataset_v11.csv
"""
import argparse
import ast
import datetime as dt
import re
import sys
import time

import numpy as np
import pandas as pd
from nltk.stem.porter import PorterStemmer
from pymongo import ASCENDING, DESCENDING, MongoClient
from sklearn.feature_extraction.text import TfidfVectorizer

stemmer = PorterStemmer()
_stem_cache = {}


def stem_word(w):
    s = _stem_cache.get(w)
    if s is None:
        s = _stem_cache[w] = stemmer.stem(w)
    return s


def to_list(value):
    """Accepts 'Action, Comedy' (latest dataset) or "[{'name': 'Action'}]" (TMDB 5000)."""
    if value is None or (isinstance(value, float) and np.isnan(value)):
        return []
    s = str(value).strip()
    if not s:
        return []
    if s.startswith("["):
        try:
            return [d["name"] if isinstance(d, dict) else str(d) for d in ast.literal_eval(s)]
        except (ValueError, SyntaxError):
            return []
    return [p.strip() for p in s.split(",") if p.strip()]


def squash(items):
    """'Science Fiction' -> 'sciencefiction' so each name stays one token (as in the notebook)."""
    return [re.sub(r"\s+", "", i).lower() for i in items]


def clean_text(text):
    text = re.sub(r"[^a-z0-9\s]", " ", str(text).lower())
    return " ".join(stem_word(w) for w in text.split())


def load(csv_path, args):
    df = pd.read_csv(csv_path, low_memory=False)
    df.columns = [c.strip() for c in df.columns]
    print(f"Loaded {len(df):,} rows, columns: {list(df.columns)}")

    required = ["id", "title", "overview", "genres"]
    missing = [c for c in required if c not in df.columns]
    if missing:
        sys.exit(f"CSV is missing required columns: {missing}")

    for col in ["vote_count", "vote_average", "popularity", "runtime"]:
        df[col] = pd.to_numeric(df.get(col), errors="coerce")
    df["vote_count"] = df["vote_count"].fillna(0)
    df["release_date"] = pd.to_datetime(df.get("release_date"), errors="coerce")
    df["year"] = df["release_date"].dt.year

    df = df.dropna(subset=["id", "title", "overview", "release_date"])
    df = df[df["overview"].astype(str).str.len() >= 30]
    if "poster_path" in df.columns:
        df = df[df["poster_path"].notna()]
    if "status" in df.columns:
        df = df[df["status"] == "Released"]
    if "adult" in df.columns:
        df = df[~df["adult"].astype(str).str.lower().isin(["true", "1"])]
    df = df[df["release_date"] <= pd.Timestamp.today()]

    recent_year = dt.date.today().year - 1
    keep = (df["vote_count"] >= args.min_votes) | (
        (df["year"] >= recent_year) & (df["vote_count"] >= args.min_votes_recent)
    )
    df = df[keep]
    df = df.drop_duplicates(subset="id")
    df = df[df["genres"].notna()]
    df = df.sort_values("vote_count", ascending=False).head(args.limit).reset_index(drop=True)
    print(f"Keeping {len(df):,} movies after filtering")
    return df


def build_tags(df):
    tags = []
    for row in df.itertuples(index=False):
        genres = squash(to_list(row.genres))
        keywords = squash(to_list(getattr(row, "keywords", None)))[:20]
        companies = squash(to_list(getattr(row, "production_companies", None)))[:2]
        cast = squash(to_list(getattr(row, "cast", None)))[:3]          # only if your CSV has it
        director = squash(to_list(getattr(row, "director", None)))[:1]  # only if your CSV has it
        tagline = "" if pd.isna(getattr(row, "tagline", np.nan)) else str(row.tagline)
        language = str(getattr(row, "original_language", "") or "")
                # genres and keywords twice: themes like "superhero" or "based on comic" should
        # count more than a random word from the overview, so Avengers finds Justice League
        parts = [clean_text(row.overview), clean_text(tagline), " ".join(genres * 2),
                 " ".join(keywords * 2), " ".join(companies), " ".join(cast), " ".join(director),
                 "lang" + language]
        tags.append(" ".join(p for p in parts if p))
    return tags


def top_neighbors(matrix, k, batch=500):
    """Cosine similarity (rows are L2-normalised) in batches; returns ids + scores of the top k."""
    n = matrix.shape[0]
    idx_out = np.zeros((n, k), dtype=np.int32)
    sim_out = np.zeros((n, k), dtype=np.float32)
    mt = matrix.T.tocsr()
    for start in range(0, n, batch):
        end = min(start + batch, n)
        sims = (matrix[start:end] @ mt).toarray().astype(np.float32)
        for r in range(end - start):
            sims[r, start + r] = -1  # never recommend the movie itself
        part = np.argpartition(-sims, k, axis=1)[:, :k]
        rows = np.arange(end - start)[:, None]
        order = np.argsort(-sims[rows, part], axis=1)
        idx_out[start:end] = part[rows, order]
        sim_out[start:end] = sims[rows, idx_out[start:end]]
        print(f"  similarity {end:,}/{n:,}", end="\r")
    print()
    return idx_out, sim_out


def num(v):
    return None if pd.isna(v) else float(v)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--csv", required=True, help="path to the TMDB movies CSV")
    ap.add_argument("--mongo-uri", default="mongodb://127.0.0.1:27017")
    ap.add_argument("--db", default="movie_recommender")
    ap.add_argument("--limit", type=int, default=30000, help="max movies to keep")
    ap.add_argument("--min-votes", type=int, default=50)
    ap.add_argument("--min-votes-recent", type=int, default=10,
                    help="lower bar for movies from last year/this year so new releases show up")
    ap.add_argument("--neighbors", type=int, default=60, help="recommendations stored per movie")
    args = ap.parse_args()

    t0 = time.time()
    df = load(args.csv, args)
    if len(df) <= args.neighbors + 1:
        sys.exit("Not enough movies after filtering - lower --min-votes.")

    print("Building tags + vectors ...")
    tags = build_tags(df)
    vec = TfidfVectorizer(max_features=20000, stop_words="english", sublinear_tf=True, min_df=2)
    matrix = vec.fit_transform(tags).tocsr()

    print("Finding similar movies ...")
    nbr_idx, nbr_sim = top_neighbors(matrix, args.neighbors)

    ids = df["id"].astype(int).tolist()
    docs = []
    for i, row in enumerate(df.itertuples(index=False)):
        title = str(row.title).strip()
        docs.append({
            "_id": ids[i],
            "title": title,
            "title_lower": title.lower(),
            "tagline": None if pd.isna(getattr(row, "tagline", np.nan)) else str(row.tagline),
            "overview": str(row.overview),
            "genres": to_list(row.genres),
            "keywords": to_list(getattr(row, "keywords", None))[:12],
            "release_date": row.release_date.to_pydatetime(),
            "year": int(row.year),
            "runtime": num(row.runtime),
            "vote_average": round(num(row.vote_average) or 0, 1),
            "vote_count": int(row.vote_count),
            "popularity": num(row.popularity) or 0.0,
            "poster_path": getattr(row, "poster_path", None),
            "backdrop_path": None if pd.isna(getattr(row, "backdrop_path", np.nan)) else row.backdrop_path,
            "imdb_id": None if pd.isna(getattr(row, "imdb_id", np.nan)) else row.imdb_id,
            "language": None if pd.isna(getattr(row, "original_language", np.nan)) else row.original_language,
            "similar": [{"id": ids[j], "score": round(float(s), 4)}
                        for j, s in zip(nbr_idx[i], nbr_sim[i])],
        })

    print("Writing to MongoDB ...")
    client = MongoClient(args.mongo_uri)
    db = client[args.db]
    db.movies.drop()
    for s in range(0, len(docs), 2000):
        db.movies.insert_many(docs[s:s + 2000])

    db.movies.create_index([("genres", ASCENDING), ("popularity", DESCENDING)])
    db.movies.create_index([("popularity", DESCENDING)])
    db.movies.create_index([("vote_average", DESCENDING), ("vote_count", DESCENDING)])
    db.movies.create_index([("release_date", DESCENDING)])
    db.movies.create_index([("title_lower", ASCENDING)])

    genre_counts = {}
    for d in docs:
        for g in d["genres"]:
            genre_counts[g] = genre_counts.get(g, 0) + 1
    db.meta.replace_one({"_id": "genres"}, {
        "_id": "genres",
        "items": [{"name": g, "count": c} for g, c in sorted(genre_counts.items())],
        "built_at": dt.datetime.utcnow(),
        "movie_count": len(docs),
    }, upsert=True)

    print(f"Done: {len(docs):,} movies, {len(genre_counts)} genres in {time.time() - t0:.0f}s")


if __name__ == "__main__":
    main()
