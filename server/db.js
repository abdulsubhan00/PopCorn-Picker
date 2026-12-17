const { MongoClient } = require('mongodb');

const uri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017';
const dbName = process.env.DB_NAME || 'movie_recommender';
const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });

let db;
async function connect() {
  await client.connect();
  db = client.db(dbName);
  return db;
}
const movies = () => db.collection('movies');
const meta = () => db.collection('meta');

module.exports = { connect, movies, meta };
