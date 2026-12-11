const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();
const gnssSimulator = require('../services/gnss-simulator');

const CA_CERT_PATH = path.join('/app/certs', 'ca.pem');

const VALID_TIMEZONES = [
    'America/New_York',
    'America/Chicago',
    'America/Denver',
    'America/Phoenix',
    'America/Los_Angeles',
    'America/Anchorage',
    'Pacific/Honolulu',
    'UTC'
];

module.exports = (db) => {
    const settings = db.collection('settings');

    // GET /api/settings
    router.get('/', async (req, res) => {
        try {
            const data = await settings.findOne({ _id: 'main' });
            res.json({
                ...data,
                simulate_location: gnssSimulator.getState(),
                available_timezones: VALID_TIMEZONES
            });
        } catch (error) {
            console.error('Error fetching settings:', error);
            res.status(500).json({ error: 'Failed to fetch settings' });
        }
    });

    // PUT /api/settings
    router.put('/', async (req, res) => {
        try {
            const { theme, timezone, clock_format, units_speed, units_temperature } = req.body;

            const updates = {};

            if (theme !== undefined) {
                if (!['dark', 'light'].includes(theme)) {
                    return res.status(400).json({ error: 'Theme must be dark or light' });
                }
                updates.theme = theme;
            }

            if (timezone !== undefined) {
                if (!VALID_TIMEZONES.includes(timezone)) {
                    return res.status(400).json({ error: 'Invalid timezone' });
                }
                updates.timezone = timezone;
            }

            if (clock_format !== undefined) {
                if (!['12h', '24h'].includes(clock_format)) {
                    return res.status(400).json({ error: 'Clock format must be 12h or 24h' });
                }
                updates.clock_format = clock_format;
            }

            if (units_speed !== undefined) {
                if (!['mph', 'kph'].includes(units_speed)) {
                    return res.status(400).json({ error: 'units_speed must be mph or kph' });
                }
                updates.units_speed = units_speed;
            }

            if (units_temperature !== undefined) {
                if (!['F', 'C'].includes(units_temperature)) {
                    return res.status(400).json({ error: 'units_temperature must be F or C' });
                }
                updates.units_temperature = units_temperature;
            }

            if (req.body.units_length !== undefined) {
                if (!['ft', 'm'].includes(req.body.units_length)) {
                    return res.status(400).json({ error: 'units_length must be ft or m' });
                }
                updates.units_length = req.body.units_length;
            }

            if (req.body.trailer_axles !== undefined) {
                const n = Number(req.body.trailer_axles);
                if (![1, 2, 3].includes(n)) {
                    return res.status(400).json({ error: 'trailer_axles must be 1, 2, or 3' });
                }
                updates.trailer_axles = n;
            }

            // Applied by the simulator service, which stores it itself.
            const simulate = req.body.simulate_location;
            if (simulate !== undefined) {
                const problem = gnssSimulator.validate(simulate);
                if (problem) {
                    return res.status(400).json({ error: problem });
                }
            }

            if (Object.keys(updates).length === 0 && simulate === undefined) {
                return res.status(400).json({ error: 'No valid fields to update' });
            }
            if (simulate !== undefined) {
                await gnssSimulator.update(simulate);
            }

            updates.updated_at = new Date();

            await settings.updateOne(
                { _id: 'main' },
                { $set: updates }
            );

            const data = await settings.findOne({ _id: 'main' });
            res.json({
                ...data,
                simulate_location: gnssSimulator.getState(),
                available_timezones: VALID_TIMEZONES
            });
        } catch (error) {
            console.error('Error updating settings:', error);
            res.status(500).json({ error: 'Failed to update settings' });
        }
    });

    // GET /api/settings/ca-certificate
    router.get('/ca-certificate', async (req, res) => {
        try {
            const pem = await fs.promises.readFile(CA_CERT_PATH, 'utf8');
            res.json({ certificate: pem, filename: 'ca.crt' });
        } catch (error) {
            if (error.code === 'ENOENT') {
                return res.status(404).json({ error: 'CA certificate not found' });
            }
            console.error('Error reading CA certificate:', error);
            res.status(500).json({ error: 'Failed to read CA certificate' });
        }
    });

    return router;
};
