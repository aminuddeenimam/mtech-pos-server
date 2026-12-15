const app = require('./app');

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`M-Tech POS server v2 running on port ${PORT}`);
  setTimeout(() => require('./push').checkFcm().catch(() => {}), 3000); // is the Android notification key working?
});

// Prepare the database in the background so the server still starts
// (and /api/health still answers) even if the database is unreachable.
require('./init')
  .initDatabase()
  .then(() => {
    // automatic daily backup, kept on the server (checked shortly after start and then every hour)
    const { dailyBackup } = require('./routes/admin');
    const run = () => dailyBackup().then((b) => b && console.log('Daily backup saved', b.id)).catch((e) => console.error('Daily backup failed:', e.message));
    setTimeout(run, 2 * 60 * 1000);
    setInterval(run, 60 * 60 * 1000).unref();
  })
  .catch((err) => console.error('Database setup failed:', err.message));
