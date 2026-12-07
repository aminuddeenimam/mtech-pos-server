// The Express app (server.js starts it; tests import it directly)
require('dotenv').config({ quiet: true });
const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' })); // bulk imports can be large

app.get('/api/health', (req, res) => res.json({ ok: true, version: 2 }));

app.use('/api', require('./routes/admin')); // login is public; everything after it needs a token
app.use('/api', require('./routes/catalog'));
app.use('/api', require('./routes/sales'));
app.use('/api', require('./routes/aftersale')); // edit invoice, faulty swap, faulty items
app.use('/api', require('./routes/requests')); // item requests between branches, notifications
app.use('/api', require('./routes/customers'));
app.use('/api', require('./routes/till'));
app.use('/api', require('./routes/reports'));
app.use('/api', require('./routes/sync'));
app.use('/api', require('./routes/ai'));
app.use('/api', require('./routes/stockops')); // manager-only router: keep last

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

module.exports = app;
