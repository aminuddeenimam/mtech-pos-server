const app = require('./app');

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => console.log(`M-Tech POS server v2 running on port ${PORT}`));

// Prepare the database in the background so the server still starts
// (and /api/health still answers) even if the database is unreachable.
require('./init')
  .initDatabase()
  .catch((err) => console.error('Database setup failed:', err.message));
