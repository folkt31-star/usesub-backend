const express = require('express');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios'); // For making secure API calls to Bigisub, Flutterwave & Resend
const { createClient } = require('@libsql/client');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

// Allowed frontend origins (QServers domain, Vercel preview, and Android/Capacitor/TWA webviews)
const allowedOrigins = [
    'https://usesub.com.ng',
    'https://www.usesub.com.ng',
    'https://usesub-omega.vercel.app',
    'http://localhost',
    'https://localhost',
    'capacitor://localhost'
];

// CORS, PWA & App-Ready Headers Middleware
app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && allowedOrigins.includes(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
    }
    res.setHeader('Vary', 'Origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-User-Phone, X-Timestamp, X-Signature');

    if (req.path === '/manifest.json' || req.path === '/sw.js') {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    }

    if (req.method === 'OPTIONS') {
        return res.sendStatus(204);
    }
    next();
});

// Middleware (preserve rawBody for HMAC webhook signature verification)
app.use(express.json({
    verify: (req, _res, buf) => {
        req.rawBody = buf ? buf.toString('utf8') : '';
    }
}));
app.use(express.static(path.join(__dirname, 'public')));

// Initialize Turso Cloud Database
const turso = createClient({
    url: process.env.TURSO_DATABASE_URL,
    authToken: process.env.TURSO_AUTH_TOKEN,
});

const processedWebhookRefs = new Set();
const VIP_SPEND_THRESHOLD = 5000;

(async () => {
    try {
        await turso.execute(`
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT,
                phone TEXT UNIQUE,
                email TEXT,
                pin TEXT,
                walletBalance REAL DEFAULT 0,
                isVerified INTEGER DEFAULT 0,
                verificationCode TEXT
            )
        `);
        // Safely add new auth & reward columns without breaking existing users or balances
        try { await turso.execute(`ALTER TABLE users ADD COLUMN googleId TEXT`); } catch (e) {}
        try { await turso.execute(`ALTER TABLE users ADD COLUMN emailVerified INTEGER DEFAULT 0`); } catch (e) {}
        try { await turso.execute(`ALTER TABLE users ADD COLUMN totalSpent REAL DEFAULT 0`); } catch (e) {}
        console.log('Connected to Turso database.');
                await turso.execute(`
            CREATE TABLE IF NOT EXISTS sms_orders (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                order_id TEXT UNIQUE,
                user_phone TEXT,
                country TEXT,
                service TEXT,
                number TEXT,
                wholesale_usd REAL,
                charged_ngn REAL,
                status TEXT DEFAULT 'pending',
                sms_code TEXT,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
        `);
        
    } catch (err) {
        console.error('Error initializing Turso database:', err.message);
    }
})();

// Fallback session tracking for single-user testing
let activeUserPhone = null;

// Helper to resolve logged-in user's phone from userPhone/phone, query, header, or fallback session
function getRequestPhone(req) {
    return (
        (req.body && req.body.userPhone) ||
        (req.query && req.query.phone) ||
        (req.body && req.body.phone) ||
        req.headers['x-user-phone'] ||
        activeUserPhone
    );
}
// Bigisub v2 Network IDs (1=MTN, 2=Glo, 3=Airtel, 4=9Mobile)
const BIGISUB_NETWORK_IDS = {
    MTN: 1,
    Glo: 2,
    Airtel: 3,
    '9mobile': 4
};

// Custom profit margins
const PROFIT_MARGIN = 60;
const CABLE_PROFIT_MARGIN = 100;
const ELECTRICITY_PROFIT_MARGIN = 100;

function getBigisubHeaders() {
    const token = String(process.env.BIGISUB_API_TOKEN || process.env.BIGISUB_TOKEN || '').trim();
    return {
        Authorization: `Token ${token}`,
        'Content-Type': 'application/json'
    };
}

// Non-disabled plans synced from Bigisub Live Catalogue across MTN, Glo, Airtel & 9mobile
const rawPlans = [
    // MTN
    { id: "mtn-20mb-1d-135", network: "MTN", name: "MTN 20MB GIFTING (1 day)", basePrice: 25, profit: PROFIT_MARGIN, bigisubPlanId: 135 },
    { id: "mtn-200mb-1d-social-137", network: "MTN", name: "MTN 200MB GIFTING (1 day ALL SOCIAL MED)", basePrice: 99, profit: PROFIT_MARGIN, bigisubPlanId: 137 },
    { id: "mtn-200mb-1d-social-306", network: "MTN", name: "MTN 200MB GIFTING (1 day ALL SOCIAL MED)", basePrice: 110, profit: PROFIT_MARGIN, bigisubPlanId: 306 },
    { id: "mtn-500mb-dt-7d-97", network: "MTN", name: "MTN 500MB DataTransfer (7days weekly)", basePrice: 355, profit: PROFIT_MARGIN, bigisubPlanId: 97 },
    { id: "mtn-500mb-sme", network: "MTN", name: "MTN 500MB SME (7-30days)", basePrice: 375, profit: PROFIT_MARGIN, bigisubPlanId: 303 },
    { id: "mtn-1gb-datatransfer-7d", network: "MTN", name: "MTN 1GB DataTransfer (7days)", basePrice: 425, profit: PROFIT_MARGIN, bigisubPlanId: 206 },
    { id: "mtn-1gb-sme-7d", network: "MTN", name: "MTN 1GB SME (7days weekly SME)", basePrice: 435, profit: PROFIT_MARGIN, bigisubPlanId: 207 },
    { id: "mtn-1gb-sme-7d-208", network: "MTN", name: "MTN 1GB SME (7days)", basePrice: 455, profit: PROFIT_MARGIN, bigisubPlanId: 208 },
    { id: "mtn-1gb-cg-2d-268", network: "MTN", name: "MTN 1GB CGIFTING (2days)", basePrice: 460, profit: PROFIT_MARGIN, bigisubPlanId: 268 },
    { id: "mtn-1gb-dt-7d-167", network: "MTN", name: "MTN 1GB DataTransfer (7days weekly)", basePrice: 480, profit: PROFIT_MARGIN, bigisubPlanId: 167 },
    { id: "mtn-500mb-gift-7d-140", network: "MTN", name: "MTN 500MB GIFTING (7days weekly)", basePrice: 485, profit: PROFIT_MARGIN, bigisubPlanId: 140 },
    { id: "mtn-1gb-gifting-1d", network: "MTN", name: "MTN 1GB GIFTING (1 day)", basePrice: 493, profit: PROFIT_MARGIN, bigisubPlanId: 161 },
    { id: "mtn-500mb-dt-30d-165", network: "MTN", name: "MTN 500MB DataTransfer (30 Days SME)", basePrice: 495, profit: PROFIT_MARGIN, bigisubPlanId: 165 },
    { id: "mtn-1-2gb-gift-30d-139", network: "MTN", name: "MTN 1.2GB GIFTING (30 days ALL SOCIAL)", basePrice: 495, profit: PROFIT_MARGIN, bigisubPlanId: 139 },
    { id: "mtn-1gb-sme-7d-168", network: "MTN", name: "MTN 1GB SME (7days weekly)", basePrice: 510, profit: PROFIT_MARGIN, bigisubPlanId: 168 },
    { id: "mtn-1gb-sme-7d-299", network: "MTN", name: "MTN 1GB SME (7days weekly)", basePrice: 530, profit: PROFIT_MARGIN, bigisubPlanId: 299 },
    { id: "mtn-1gb-cg-30d-336", network: "MTN", name: "MTN 1GB CGIFTING (30 days)", basePrice: 550, profit: PROFIT_MARGIN, bigisubPlanId: 336 },
    { id: "mtn-1gb-sme-30d", network: "MTN", name: "MTN 1GB SME (30 Days)", basePrice: 640, profit: PROFIT_MARGIN, bigisubPlanId: 2 },
    { id: "mtn-1-5gb-gift-2d-228", network: "MTN", name: "MTN 1.5GB GIFTING (2days)", basePrice: 640, profit: PROFIT_MARGIN, bigisubPlanId: 228 },
    { id: "mtn-1gb-cg-30d-331", network: "MTN", name: "MTN 1GB CGIFTING (30 days)", basePrice: 640, profit: PROFIT_MARGIN, bigisubPlanId: 331 },
    { id: "mtn-1gb-dt-30d-83", network: "MTN", name: "MTN 1GB DataTransfer (30 Days SME)", basePrice: 650, profit: PROFIT_MARGIN, bigisubPlanId: 83 },
    { id: "mtn-1gb-sme-30d-297", network: "MTN", name: "MTN 1GB SME (30 Days)", basePrice: 670, profit: PROFIT_MARGIN, bigisubPlanId: 297 },
    { id: "mtn-1-5gb-gifting-2d", network: "MTN", name: "MTN 1.5GB GIFTING (2 days)", basePrice: 700, profit: PROFIT_MARGIN, bigisubPlanId: 162 },
    { id: "mtn-1-2gb-gifting-7d", network: "MTN", name: "MTN 1.2GB GIFTING (7days weekly)", basePrice: 820, profit: PROFIT_MARGIN, bigisubPlanId: 181 },
    { id: "mtn-3-5gb-gift-1d-199", network: "MTN", name: "MTN 3.5GB GIFTING (Daily)", basePrice: 995, profit: PROFIT_MARGIN, bigisubPlanId: 199 },
    { id: "mtn-3-2gb-gift-2d-266", network: "MTN", name: "MTN 3.2GB GIFTING (2 days)", basePrice: 995, profit: PROFIT_MARGIN, bigisubPlanId: 266 },
    { id: "mtn-2gb-sme-30d", network: "MTN", name: "MTN 2GB SME (30 Days)", basePrice: 1160, profit: PROFIT_MARGIN, bigisubPlanId: 3 },
    { id: "mtn-2gb-dt-30d-84", network: "MTN", name: "MTN 2GB DataTransfer (30Days SME)", basePrice: 1180, profit: PROFIT_MARGIN, bigisubPlanId: 84 },
    { id: "mtn-4gb-gifting-2d", network: "MTN", name: "MTN 4GB GIFTING (2days)", basePrice: 1195, profit: PROFIT_MARGIN, bigisubPlanId: 210 },
    { id: "mtn-2gb-sme-30d-300", network: "MTN", name: "MTN 2GB SME (30 Days)", basePrice: 1200, profit: PROFIT_MARGIN, bigisubPlanId: 300 },
    { id: "mtn-4gb-gift-2d-312", network: "MTN", name: "MTN 4GB GIFTING (2days)", basePrice: 1315, profit: PROFIT_MARGIN, bigisubPlanId: 312 },
    { id: "mtn-2gb-gifting-30d", network: "MTN", name: "MTN 2GB GIFTING (30 days)", basePrice: 1495, profit: PROFIT_MARGIN, bigisubPlanId: 163 },
    { id: "mtn-3-5gb-gift-7d-211", network: "MTN", name: "MTN 3.5GB GIFTING (7days)", basePrice: 1499, profit: PROFIT_MARGIN, bigisubPlanId: 211 },
    { id: "mtn-3gb-sme-30d", network: "MTN", name: "MTN 3GB SME (30 Days)", basePrice: 1720, profit: PROFIT_MARGIN, bigisubPlanId: 4 },
    { id: "mtn-3gb-dt-30d-85", network: "MTN", name: "MTN 3GB DataTransfer (30Days SME)", basePrice: 1750, profit: PROFIT_MARGIN, bigisubPlanId: 85 },
    { id: "mtn-3gb-sme-30d-301", network: "MTN", name: "MTN 3GB SME (30 Days)", basePrice: 1770, profit: PROFIT_MARGIN, bigisubPlanId: 301 },
    { id: "mtn-2-7gb-gift-30d-143", network: "MTN", name: "MTN 2.7GB GIFTING (30 Days)", basePrice: 1985, profit: PROFIT_MARGIN, bigisubPlanId: 143 },
    { id: "mtn-5gb-cg-30d-332", network: "MTN", name: "MTN 5GB CGIFTING (30 days)", basePrice: 2050, profit: PROFIT_MARGIN, bigisubPlanId: 332 },
    { id: "mtn-5gb-dt-30d-86", network: "MTN", name: "MTN 5GB DataTransfer (30Days SME)", basePrice: 2100, profit: PROFIT_MARGIN, bigisubPlanId: 86 },
    { id: "mtn-5gb-cg-30d-337", network: "MTN", name: "MTN 5GB CGIFTING (30 days)", basePrice: 2120, profit: PROFIT_MARGIN, bigisubPlanId: 337 },
    { id: "mtn-5gb-sme-30d", network: "MTN", name: "MTN 5GB SME (30 Days)", basePrice: 2200, profit: PROFIT_MARGIN, bigisubPlanId: 5 },
    { id: "mtn-5gb-sme-30d-302", network: "MTN", name: "MTN 5GB SME (30 Days)", basePrice: 2220, profit: PROFIT_MARGIN, bigisubPlanId: 302 },
    { id: "mtn-8-5gb-gift-30d-144", network: "MTN", name: "MTN 8.5GB GIFTING (30 Days)", basePrice: 2487, profit: PROFIT_MARGIN, bigisubPlanId: 144 },
    { id: "mtn-11gb-gift-7d-169", network: "MTN", name: "MTN 11GB GIFTING (7days weekly)", basePrice: 3488, profit: PROFIT_MARGIN, bigisubPlanId: 169 },
    { id: "mtn-7gb-gift-30d-145", network: "MTN", name: "MTN 7GB GIFTING (30 Days)", basePrice: 3500, profit: PROFIT_MARGIN, bigisubPlanId: 145 },
    { id: "mtn-15gb-gift-7d-264", network: "MTN", name: "MTN 15GB GIFTING (7 days)", basePrice: 3990, profit: PROFIT_MARGIN, bigisubPlanId: 264 },
    { id: "mtn-12-5gb-gift-14d-260", network: "MTN", name: "MTN 12.5GB GIFTING (14 days)", basePrice: 4450, profit: PROFIT_MARGIN, bigisubPlanId: 260 },
    { id: "mtn-10gb-gift-30d-146", network: "MTN", name: "MTN 10GB GIFTING (30 Days)", basePrice: 4466, profit: PROFIT_MARGIN, bigisubPlanId: 146 },
    { id: "mtn-15gb-cg-30d-333", network: "MTN", name: "MTN 15GB CGIFTING (30 days)", basePrice: 4900, profit: PROFIT_MARGIN, bigisubPlanId: 333 },
    { id: "mtn-12-5gb-gift-30d-147", network: "MTN", name: "MTN 12.5GB GIFTING (30 Days)", basePrice: 5460, profit: PROFIT_MARGIN, bigisubPlanId: 147 },
    { id: "mtn-18gb-gift-14d-261", network: "MTN", name: "MTN 18GB GIFTING (14 days)", basePrice: 5975, profit: PROFIT_MARGIN, bigisubPlanId: 261 },
    { id: "mtn-16-5gb-gift-30d-148", network: "MTN", name: "MTN 16.5GB GIFTING (30 Days)", basePrice: 6460, profit: PROFIT_MARGIN, bigisubPlanId: 148 },
    { id: "mtn-20gb-cg-30d-334", network: "MTN", name: "MTN 20GB CGIFTING (30 days)", basePrice: 6500, profit: PROFIT_MARGIN, bigisubPlanId: 334 },
    { id: "mtn-20gb-gift-30d-149", network: "MTN", name: "MTN 20GB GIFTING (30 Days)", basePrice: 7455, profit: PROFIT_MARGIN, bigisubPlanId: 149 },
    { id: "mtn-28gb-gift-14d-262", network: "MTN", name: "MTN 28GB GIFTING (14 days)", basePrice: 7940, profit: PROFIT_MARGIN, bigisubPlanId: 262 },
    { id: "mtn-25gb-gift-30d-150", network: "MTN", name: "MTN 25GB GIFTING (30 Days)", basePrice: 8950, profit: PROFIT_MARGIN, bigisubPlanId: 150 },
    { id: "mtn-40gb-gift-14d-263", network: "MTN", name: "MTN 40GB GIFTING (14 days)", basePrice: 9920, profit: PROFIT_MARGIN, bigisubPlanId: 263 },
    { id: "mtn-36gb-gift-30d-152", network: "MTN", name: "MTN 36GB GIFTING (30 Days)", basePrice: 10940, profit: PROFIT_MARGIN, bigisubPlanId: 152 },

    // Glo
    { id: "glo-1gb", network: "Glo", name: "Glo 1GB SME (1 day)", basePrice: 245, profit: PROFIT_MARGIN, bigisubPlanId: 254 },
    { id: "glo-1gb-sme-1d-304", network: "Glo", name: "Glo 1GB SME (1 days)", basePrice: 270, profit: PROFIT_MARGIN, bigisubPlanId: 304 },
    { id: "glo-1gb-datatransfer-1d-social", network: "Glo", name: "Glo 1GB DataTransfer (1day all social med)", basePrice: 290, profit: PROFIT_MARGIN, bigisubPlanId: 215 },
    { id: "glo-1gb-datatransfer-social", network: "Glo", name: "Glo 1GB DataTransfer (social plan)", basePrice: 300, profit: PROFIT_MARGIN, bigisubPlanId: 253 },
    { id: "glo-1-5gb-sme-1d", network: "Glo", name: "Glo 1.5GB SME (1 day)", basePrice: 350, profit: PROFIT_MARGIN, bigisubPlanId: 265 },
    { id: "glo-1gb-cgifting-7d", network: "Glo", name: "Glo 1GB CGIFTING (7 days)", basePrice: 375, profit: PROFIT_MARGIN, bigisubPlanId: 256 },
    { id: "glo-1gb-cg-3d-259", network: "Glo", name: "Glo 1GB CGIFTING (3 days)", basePrice: 385, profit: PROFIT_MARGIN, bigisubPlanId: 259 },
    { id: "glo-1gb-cgifting-3d", network: "Glo", name: "Glo 1GB CGIFTING (3 days)", basePrice: 400, profit: PROFIT_MARGIN, bigisubPlanId: 257 },
    { id: "glo-1gb-cg-7d-308", network: "Glo", name: "Glo 1GB CGIFTING (7 days)", basePrice: 415, profit: PROFIT_MARGIN, bigisubPlanId: 308 },
    { id: "glo-1-024gb-cgifting-30d", network: "Glo", name: "Glo 1.024GB CGIFTING (30 Days CG)", basePrice: 435, profit: PROFIT_MARGIN, bigisubPlanId: 29 },
    { id: "glo-1-5gb-dt-254", network: "Glo", name: "Glo 1.5GB DataTransfer (social plan)", basePrice: 499, profit: PROFIT_MARGIN, bigisubPlanId: 254 },
    { id: "glo-2gb-cgifting-30d", network: "Glo", name: "Glo 2GB CGIFTING (30 Days CG)", basePrice: 890, profit: PROFIT_MARGIN, bigisubPlanId: 30 },
    { id: "glo-3gb-cg-3d-282", network: "Glo", name: "Glo 3GB CGIFTING (3 days)", basePrice: 1155, profit: PROFIT_MARGIN, bigisubPlanId: 282 },
    { id: "glo-3gb-cgifting-7d", network: "Glo", name: "Glo 3GB CGIFTING (7 days)", basePrice: 1200, profit: PROFIT_MARGIN, bigisubPlanId: 283 },
    { id: "glo-5gb-cg-3d-284", network: "Glo", name: "Glo 5GB CGIFTING (3 days)", basePrice: 1925, profit: PROFIT_MARGIN, bigisubPlanId: 284 },
    { id: "glo-5gb-cgifting-7d", network: "Glo", name: "Glo 5GB CGIFTING (7 days)", basePrice: 1995, profit: PROFIT_MARGIN, bigisubPlanId: 285 },
    { id: "glo-3-072gb-cgifting-30d", network: "Glo", name: "Glo 3.072GB CGIFTING (30 Days CG)", basePrice: 2225, profit: PROFIT_MARGIN, bigisubPlanId: 32 },

    // Airtel
    { id: "airtel-1gb-3d-social", network: "Airtel", name: "Airtel 1GB GIFTING (3 days social bundle)", basePrice: 303, profit: PROFIT_MARGIN, bigisubPlanId: 342 },
    { id: "airtel-500mb-1d", network: "Airtel", name: "Airtel 500MB GIFTING (1 day)", basePrice: 356, profit: PROFIT_MARGIN, bigisubPlanId: 339 },
    { id: "airtel-1gb-1d", network: "Airtel", name: "Airtel 1GB GIFTING (1 day)", basePrice: 505, profit: PROFIT_MARGIN, bigisubPlanId: 340 },
    { id: "airtel-2gb-2d-a", network: "Airtel", name: "Airtel 2GB GIFTING (2 days)", basePrice: 612, profit: PROFIT_MARGIN, bigisubPlanId: 173 },
    { id: "airtel-1gb", network: "Airtel", name: "Airtel 1GB GIFTING (7days weekly)", basePrice: 801, profit: PROFIT_MARGIN, bigisubPlanId: 172 },
    { id: "airtel-4gb-2d", network: "Airtel", name: "Airtel 4GB GIFTING (2 days)", basePrice: 1010, profit: PROFIT_MARGIN, bigisubPlanId: 200 },
    { id: "airtel-2gb-30d", network: "Airtel", name: "Airtel 2GB GIFTING (30Days)", basePrice: 1503, profit: PROFIT_MARGIN, bigisubPlanId: 175 },
    { id: "airtel-6gb-2d", network: "Airtel", name: "Airtel 6GB GIFTING (2 days)", basePrice: 1517, profit: PROFIT_MARGIN, bigisubPlanId: 247 },
    { id: "airtel-3gb-30d", network: "Airtel", name: "Airtel 3GB GIFTING (30Days)", basePrice: 2008, profit: PROFIT_MARGIN, bigisubPlanId: 176 },
    { id: "airtel-4gb-30d", network: "Airtel", name: "Airtel 4GB GIFTING (30 Days)", basePrice: 2538, profit: PROFIT_MARGIN, bigisubPlanId: 203 },
    { id: "airtel-10gb", network: "Airtel", name: "Airtel 10GB SME (30 Days)", basePrice: 3450, profit: PROFIT_MARGIN, bigisubPlanId: 105 },
    { id: "airtel-10gb-30d", network: "Airtel", name: "Airtel 10GB GIFTING (30 Days)", basePrice: 4056, profit: PROFIT_MARGIN, bigisubPlanId: 178 },

    // 9mobile
    { id: "9mobile-250mb-7d", network: "9mobile", name: "9mobile 250MB DataTransfer (7days weekly)", basePrice: 197, profit: PROFIT_MARGIN, bigisubPlanId: 188 },
    { id: "9mobile-650mb-3d", network: "9mobile", name: "9mobile 650MB DataTransfer (3 days)", basePrice: 404, profit: PROFIT_MARGIN, bigisubPlanId: 189 },
    { id: "9mobile-2gb-30d", network: "9mobile", name: "9mobile 2GB DataTransfer (30 Days)", basePrice: 990, profit: PROFIT_MARGIN, bigisubPlanId: 190 },
    { id: "9mobile-2-3gb-30d", network: "9mobile", name: "9mobile 2.3GB DataTransfer (30 Days)", basePrice: 1190, profit: PROFIT_MARGIN, bigisubPlanId: 191 },
    { id: "9mobile-4-5gb-30d", network: "9mobile", name: "9mobile 4.5GB DataTransfer (30Days)", basePrice: 1985, profit: PROFIT_MARGIN, bigisubPlanId: 192 },
    { id: "9mobile-5-2gb-30d", network: "9mobile", name: "9mobile 5.2GB DataTransfer (30 Days)", basePrice: 2477, profit: PROFIT_MARGIN, bigisubPlanId: 193 },
    { id: "9mobile-6-2gb-30d", network: "9mobile", name: "9mobile 6.2GB DataTransfer (30 Days)", basePrice: 2972, profit: PROFIT_MARGIN, bigisubPlanId: 194 }
];

const localDataPlans = rawPlans.map(plan => ({
    ...plan,
    price: Number((plan.basePrice + plan.profit).toFixed(2))
}));

// Helper Function: Validate Nigerian Network Prefixes (includes 0704 and normalizes 234)
function isValidNetworkPrefix(network, phone) {
    const digits = String(phone || '').replace(/\D/g, '');
    const normalizedPhone = digits.startsWith('234') && digits.length >= 13
        ? '0' + digits.slice(3)
        : digits;

    const mtnPrefixes = ['0803', '0806', '0703', '0704', '0706', '0810', '0813', '0814', '0816', '0903', '0906', '0913', '0916'];
    const airtelPrefixes = ['0802', '0808', '0701', '0708', '0812', '0901', '0902', '0904', '0907', '0912'];
    const gloPrefixes = ['0805', '0807', '0705', '0811', '0815', '0707', '0905', '0915'];
    const mobile9Prefixes = ['0809', '0817', '0818', '0908', '0909'];

    if (network === 'MTN') return mtnPrefixes.some(p => normalizedPhone.startsWith(p));
    if (network === 'Airtel') return airtelPrefixes.some(p => normalizedPhone.startsWith(p));
    if (network === 'Glo') return gloPrefixes.some(p => normalizedPhone.startsWith(p));
    if (network === '9mobile') return mobile9Prefixes.some(p => normalizedPhone.startsWith(p));

    return true;
     }
        // App & PWA Readiness Endpoints
app.get('/api/health', (_req, res) => {
    res.json({ success: true, service: 'USEsub API', status: 'ok', timestamp: new Date().toISOString() });
});

app.get('/api/app-config', (_req, res) => {
    res.json({
        success: true,
        appName: 'USEsub',
        domain: 'https://usesub.com.ng',
        vipThreshold: VIP_SPEND_THRESHOLD,
        margins: {
            data: PROFIT_MARGIN,
            cable: CABLE_PROFIT_MARGIN,
            electricity: ELECTRICITY_PROFIT_MARGIN
        }
    });
});

// Buy Airtime via Bigisub VTU
app.post('/api/buy-airtime', async (req, res) => {
    try {
        const userPhone = getRequestPhone(req);
        const { recipientPhone, network, amount } = req.body || {};
        const numericAmount = Number(amount);
        const cleanRecipient = String(recipientPhone || '').trim();
        const normalizedNetwork = String(network || '').trim();
        const networkKey = Object.keys(BIGISUB_NETWORK_IDS).find(
            (k) => k.toUpperCase() === normalizedNetwork.toUpperCase()
        );
        const networkId = networkKey ? BIGISUB_NETWORK_IDS[networkKey] : null;

        if (!userPhone || !cleanRecipient || !networkId || !numericAmount || numericAmount < 50) {
            return res.status(400).json({ success: false, message: 'Invalid airtime request details.' });
        }

        const prefixNetworkMap = {
            MTN: 'MTN',
            GLO: 'Glo',
            AIRTEL: 'Airtel',
            '9MOBILE': '9mobile'
        };
        const prefixCheckNetwork = prefixNetworkMap[networkKey.toUpperCase()];

        if (!isValidNetworkPrefix(prefixCheckNetwork, cleanRecipient)) {
            return res.status(400).json({
                success: false,
                message: `The number ${cleanRecipient} does not match ${networkKey}. Please check the network and try again.`
            });
        }

        const userRes = await turso.execute({
            sql: 'SELECT * FROM users WHERE phone = ?',
            args: [userPhone]
        });
        const row = userRes.rows[0];

        if (!row) {
            return res.status(400).json({ success: false, message: 'User session not found.' });
        }

        if (Number(row.walletBalance || 0) < numericAmount) {
            return res.status(400).json({ success: false, message: 'Insufficient wallet balance.' });
        }

        const bigisubPin = String(process.env.BIGISUB_PIN || process.env.BIGISUB_ACCOUNT_PIN || '').trim();

        const bigisubRes = await axios.post(
            'https://api.bigisub.ng/api/v2/vtu/airtime/purchase/',
            {
                network: networkId,
                phone_number: cleanRecipient,
                amount: String(numericAmount),
                airtime_type: 'vtu',
                pin: bigisubPin
            },
            { headers: getBigisubHeaders() }
        );

        const bigisubData = bigisubRes.data || {};
        if (bigisubData.success === false) {
            return res.status(400).json({
                success: false,
                message: bigisubData.message || 'Bigisub airtime delivery failed.'
            });
        }

        const newBalance = Number((Number(row.walletBalance || 0) - numericAmount).toFixed(2));
        const newTotalSpent = Number((Number(row.totalSpent || 0) + numericAmount).toFixed(2));
        await turso.execute({
            sql: 'UPDATE users SET walletBalance = ?, totalSpent = ? WHERE phone = ?',
            args: [newBalance, newTotalSpent, userPhone]
        });

        return res.json({
            success: true,
            message: `₦${numericAmount} ${networkKey} airtime sent to ${cleanRecipient}!`,
            newBalance,
            totalSpent: newTotalSpent
        });
    } catch (err) {
        console.error('Airtime route error:', err.message, err.response?.data || '');
        const apiMsg = err.response?.data?.message;
        return res.status(500).json({ success: false, message: apiMsg || 'Error processing airtime purchase.' });
    }
});

// Get current user from database
app.get('/api/user', async (req, res) => {
    const targetPhone = getRequestPhone(req);
    if (!targetPhone) {
        return res.json({ success: false, message: "Not logged in" });
    }

    try {
        const result = await turso.execute({
            sql: 'SELECT * FROM users WHERE phone = ?',
            args: [targetPhone]
        });
        const row = result.rows[0];
        if (!row) {
            return res.json({ success: false, message: "User session not found" });
        }
        return res.json({
            success: true,
            user: {
                name: row.name,
                phone: row.phone,
                email: row.email,
                walletBalance: row.walletBalance,
                totalSpent: Number(row.totalSpent || 0),
                pin: row.pin
            }
        });
    } catch (err) {
        console.error('Get user error:', err.message);
        return res.json({ success: false, message: "Database error loading user." });
    }
});

// Step 1: Register User (Saves to Turso & generates OTP)
app.post('/api/register', async (req, res) => {
    const { name, phone, email, pin } = req.body || {};
    const cleanPhone = String(phone || '').trim();
    const cleanPin = String(pin || '').trim();

    if (!cleanPhone || cleanPhone.length < 10 || !cleanPin || cleanPin.length < 4) {
        return res.json({ success: false, message: "Please enter a valid phone number and 4-digit PIN." });
    }

    const verificationCode = Math.floor(1000 + Math.random() * 9000).toString();

    try {
        const existingRes = await turso.execute({
            sql: 'SELECT * FROM users WHERE phone = ?',
            args: [cleanPhone]
        });
        const row = existingRes.rows[0];

        if (row) {
            await turso.execute({
                sql: 'UPDATE users SET name = ?, pin = ?, verificationCode = ? WHERE phone = ?',
                args: [name || "User", cleanPin, verificationCode, cleanPhone]
            });
            console.log(`[OTP RESENT] Verification code for ${cleanPhone} is: ${verificationCode}`);
            return res.json({
                success: true,
                requiresVerification: true,
                phone: cleanPhone,
                message: `Verification code sent! (Check Render server logs for code: ${verificationCode})`
            });
        }

        await turso.execute({
            sql: 'INSERT INTO users (name, phone, email, pin, walletBalance, isVerified, verificationCode) VALUES (?, ?, ?, ?, 0, 0, ?)',
            args: [name || "User", cleanPhone, email || "", cleanPin, verificationCode]
        });
        console.log(`[OTP SENT] Verification code for ${cleanPhone} is: ${verificationCode}`);
        return res.json({
            success: true,
            requiresVerification: true,
            phone: cleanPhone,
            message: `Verification code sent! (Check Render server logs for code: ${verificationCode})`
        });
    } catch (err) {
        console.error('Register error:', err.message);
        return res.json({ success: false, message: "Database error during registration." });
    }
});

// Step 2: Verify Phone Number with OTP Code
app.post('/api/verify-otp', async (req, res) => {
    const cleanPhone = String((req.body && req.body.phone) || '').trim();
    const cleanCode = String((req.body && req.body.code) || '').trim();

    try {
        const result = await turso.execute({
            sql: 'SELECT * FROM users WHERE phone = ?',
            args: [cleanPhone]
        });
        const user = result.rows[0];

        if (!user) {
            return res.json({ success: false, message: "User not found." });
        }

        if (String(user.verificationCode) !== cleanCode) {
            return res.json({ success: false, message: "Invalid verification code." });
        }

        await turso.execute({
            sql: 'UPDATE users SET isVerified = 1 WHERE phone = ?',
            args: [cleanPhone]
        });

        activeUserPhone = cleanPhone;
        return res.json({
            success: true,
            message: "Account verified successfully!",
            user: {
                name: user.name,
                phone: user.phone,
                walletBalance: user.walletBalance
            }
        });
    } catch (err) {
        console.error('Verify OTP error:', err.message);
        return res.json({ success: false, message: "Verification state error." });
    }
});

// Endpoint for frontend to fetch plans (includes profit in price)
app.get('/api/data-plans', (req, res) => {
    res.json({ success: true, plans: localDataPlans });
});

// Endpoint to fund wallet manually (or test)
app.post('/api/fund-wallet', async (req, res) => {
    const targetPhone = getRequestPhone(req);
    if (!targetPhone) {
        return res.json({ success: false, message: "Please log in first." });
    }

    const addAmount = parseFloat(req.body && req.body.amount);

    if (!addAmount || addAmount <= 0) {
        return res.json({ success: false, message: "Enter a valid funding amount." });
    }

    try {
        const result = await turso.execute({
            sql: 'SELECT walletBalance FROM users WHERE phone = ?',
            args: [targetPhone]
        });
        const row = result.rows[0];

        if (!row) {
            return res.json({ success: false, message: "User session not found." });
        }

        const newBalance = Number((Number(row.walletBalance || 0) + addAmount).toFixed(2));

        await turso.execute({
            sql: 'UPDATE users SET walletBalance = ? WHERE phone = ?',
            args: [newBalance, targetPhone]
        });

        return res.json({
            success: true,
            message: `Successfully added ₦${addAmount} to your wallet!`,
            newBalance: newBalance
        });
    } catch (err) {
        console.error('Fund wallet error:', err.message);
        return res.json({ success: false, message: "Failed to update wallet balance." });
    }
});

// Flutterwave Webhook Endpoint for Automated Card/Bank Funding
app.post('/api/flw-webhook', async (req, res) => {
    const event = req.body;
    if (event && event.event === 'charge.completed' && event.data && event.data.status === 'successful') {
        const customerEmail = event.data.customer && event.data.customer.email;
        const amountPaid = parseFloat(event.data.amount);

        if (customerEmail && amountPaid > 0) {
            try {
                const result = await turso.execute({
                    sql: 'SELECT * FROM users WHERE email = ? OR phone = ?',
                    args: [customerEmail, customerEmail]
                });
                const user = result.rows[0];

                if (user) {
                    const newBalance = Number((Number(user.walletBalance || 0) + amountPaid).toFixed(2));
                    await turso.execute({
                        sql: 'UPDATE users SET walletBalance = ? WHERE id = ?',
                        args: [newBalance, user.id]
                    });
                    console.log(`[FLUTTERWAVE FUNDING SUCCESS] Credited ₦${amountPaid} to user ${user.phone}`);
                }
            } catch (err) {
                console.error('[FLUTTERWAVE WEBHOOK DB ERROR]', err.message);
            }
        }
    }
    res.sendStatus(200);
});

// Verify Flutterwave payment on backend before crediting user wallet
app.post('/api/verify-flw-payment', async (req, res) => {
    const targetPhone = getRequestPhone(req);
    const { transaction_id } = req.body || {};

    if (!targetPhone || !transaction_id) {
        return res.json({ success: false, message: "Missing user session or transaction ID." });
    }

    try {
        const flwResponse = await axios.get(
            `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(transaction_id)}/verify`,
            {
                headers: {
                    Authorization: `Bearer ${String(process.env.FLW_SECRET_KEY || '').trim()}`
                }
            }
        );

        const txData = flwResponse.data && flwResponse.data.data;
        if (
            flwResponse.data &&
            flwResponse.data.status === 'success' &&
            txData &&
            txData.status === 'successful' &&
            txData.currency === 'NGN' &&
            Number(txData.amount) > 0
        ) {
            const paidAmount = Number(txData.amount);
            const result = await turso.execute({
                sql: 'SELECT walletBalance FROM users WHERE phone = ?',
                args: [targetPhone]
            });
            const row = result.rows[0];

            if (!row) {
                return res.json({ success: false, message: "User account not found." });
            }

            const newBalance = Number((Number(row.walletBalance || 0) + paidAmount).toFixed(2));
            await turso.execute({
                sql: 'UPDATE users SET walletBalance = ? WHERE phone = ?',
                args: [newBalance, targetPhone]
            });

            return res.json({
                success: true,
                message: `Wallet credited with ₦${paidAmount}!`,
                newBalance: newBalance
            });
        }

        return res.json({ success: false, message: "Payment could not be verified as successful." });
    } catch (error) {
        console.error("Flutterwave verify error:", error.message, error.response?.data || "");
        return res.json({ success: false, message: "Payment verification failed." });
    }
});

// Endpoint to process data purchase via Bigisub API & Turso balance update
app.post('/api/buy-data', async (req, res) => {
    const targetPhone = getRequestPhone(req);
    if (!targetPhone) {
        return res.json({ success: false, message: "Please log in first." });
    }

    const { network, planId, bigisubPlanId, basePrice, planName, phone, pin } = req.body || {};
    const recipientPhone = String(phone || '').trim();
    const userPin = String(pin || '').trim();
    const networkId = BIGISUB_NETWORK_IDS[network];

    let plan = localDataPlans.find(p => p.id === planId || String(p.bigisubPlanId) === String(planId));
    if (!plan && bigisubPlanId && Number(basePrice) > 0) {
        const cleanBase = Number(basePrice);
        plan = {
            id: String(planId || bigisubPlanId),
            network,
            name: String(planName || `${network} Data Plan`),
            basePrice: cleanBase,
            profit: PROFIT_MARGIN,
            price: Number((cleanBase + PROFIT_MARGIN).toFixed(2)),
            bigisubPlanId: Number(bigisubPlanId)
        };
    }

    if (!plan || !networkId) {
        return res.json({ success: false, message: "Invalid network or data plan selected." });
    }

    if (!recipientPhone || recipientPhone.length < 10) {
        return res.json({ success: false, message: "Please enter a valid recipient phone number." });
    }

    if (!isValidNetworkPrefix(network, recipientPhone)) {
        return res.json({ success: false, message: `Invalid phone number prefix for ${network}. Please check the number.` });
    }

    const bigisubPin = String(process.env.BIGISUB_ACCOUNT_PIN || process.env.BIGISUB_PIN || userPin).trim();

    try {
        const result = await turso.execute({
            sql: 'SELECT * FROM users WHERE phone = ?',
            args: [targetPhone]
        });
        const user = result.rows[0];

        if (!user) {
            return res.json({ success: false, message: "User session not found." });
        }

        if (userPin !== String(user.pin)) {
            return res.json({ success: false, message: "Incorrect transaction PIN." });
        }

        if (Number(user.walletBalance || 0) < plan.price) {
            return res.json({ success: false, message: "Insufficient wallet balance. Please fund your wallet." });
        }

        const bigisubRes = await axios.post(
            'https://api.bigisub.ng/api/v2/vtu/data/purchase/',
            {
                network: networkId,
                plan: Number(plan.bigisubPlanId),
                phone_number: recipientPhone,
                pin: bigisubPin,
                ported_number: true
            },
            { headers: getBigisubHeaders() }
        );

        const bigisubData = bigisubRes.data || {};
        if (bigisubData.success === false) {
            return res.json({
                success: false,
                message: bigisubData.message || "Bigisub data delivery failed."
            });
        }

        const newBalance = Number((Number(user.walletBalance || 0) - plan.price).toFixed(2));
        const newTotalSpent = Number((Number(user.totalSpent || 0) + plan.price).toFixed(2));

        await turso.execute({
            sql: 'UPDATE users SET walletBalance = ?, totalSpent = ? WHERE phone = ?',
            args: [newBalance, newTotalSpent, targetPhone]
        });

        const ref = bigisubData.reference || bigisubData.transaction_id || 'N/A';
        console.log(`[BIGISUB API SUCCESS] Ref: ${ref} | Phone: ${recipientPhone} | Plan: ${plan.name}`);

        return res.json({
            success: true,
            message: `${plan.name} sent to ${recipientPhone}!`,
            newBalance: newBalance,
            totalSpent: newTotalSpent,
            reference: ref
        });
    } catch (error) {
        console.error("Bigisub data purchase error:", error.message, error.response?.data || "");
        const apiMsg = error.response?.data?.message;
        return res.json({ success: false, message: apiMsg || "Data purchase failed. Please try again." });
    }
});
              const VALID_CABLE_PROVIDERS = ['dstv', 'gotv', 'startimes', 'showmax'];

// Fetch Cable TV plans from Bigisub and add ₦100 profit margin per plan
app.get('/api/cable-plans', async (req, res) => {
    const rawProvider = String((req.query && req.query.provider) || '').trim().toLowerCase();
    const provider = VALID_CABLE_PROVIDERS.includes(rawProvider) ? rawProvider : '';

    try {
        const url = provider
            ? `https://api.bigisub.ng/api/v2/vtu/cable/plans/?cable_name=${encodeURIComponent(provider)}`
            : 'https://api.bigisub.ng/api/v2/vtu/cable/plans/';

        const response = await axios.get(url, { headers: getBigisubHeaders() });
        const payload = response.data || {};
        const rawList = Array.isArray(payload.data)
            ? payload.data
            : (Array.isArray(payload.plans) ? payload.plans : []);

        const plans = rawList
            .map((item, idx) => {
                const basePrice = Number(item.amount ?? item.price ?? 0);
                if (!basePrice || basePrice <= 0) return null;
                const cableName = String(item.cable_name || item.cable_type || provider || 'cable').toLowerCase();
                return {
                    id: String(item.id ?? `${cableName}-${idx + 1}`),
                    provider: cableName,
                    name: String(item.product_name || item.name || item.variation_code || 'Cable Plan'),
                    variationCode: String(item.variation_code || ''),
                    basePrice,
                    profit: CABLE_PROFIT_MARGIN,
                    price: Number((basePrice + CABLE_PROFIT_MARGIN).toFixed(2))
                };
            })
            .filter(Boolean);

        return res.json({ success: true, plans });
    } catch (err) {
        console.error('Cable plans error:', err.message, err.response?.data || '');
        return res.status(500).json({ success: false, message: 'Could not load Cable TV plans.' });
    }
});

// Verify smartcard / IUC number before purchase
app.post('/api/verify-smartcard', async (req, res) => {
    const { provider, cardNo } = req.body || {};
    const cleanProvider = String(provider || '').trim().toLowerCase();
    const cleanCardNo = String(cardNo || '').trim();

    if (!VALID_CABLE_PROVIDERS.includes(cleanProvider)) {
        return res.status(400).json({ success: false, message: 'Please select a valid Cable TV provider.' });
    }
    if (!cleanCardNo || cleanCardNo.length < 8) {
        return res.status(400).json({ success: false, message: 'Enter a valid Smartcard / IUC number (at least 8 characters).' });
    }

    try {
        const response = await axios.post(
            'https://api.bigisub.ng/api/v2/vtu/cable/verify/',
            {
                cable_name: cleanProvider,
                card_no: cleanCardNo
            },
            { headers: getBigisubHeaders() }
        );

        const body = response.data || {};
        const info = body.data || body;
        const customerName = String(info.customer_name || info.Customer || info.name || '').trim();

        if (body.success === false || info.valid === false || !customerName) {
            return res.status(400).json({
                success: false,
                message: body.message || 'Smartcard / IUC number could not be verified.'
            });
        }

        return res.json({
            success: true,
            customerName,
            currentBouquet: String(info.current_bouquet || info.bouquet || 'Active / Standard'),
            cardNumber: String(info.card_number || cleanCardNo),
            provider: cleanProvider
        });
    } catch (err) {
        console.error('Smartcard verify error:', err.message, err.response?.data || '');
        const apiMsg = err.response?.data?.message;
        return res.status(400).json({
            success: false,
            message: apiMsg || 'Unable to verify smartcard number right now.'
        });
    }
});

// Purchase Cable TV subscription (charges basePrice + ₦100 profit margin)
app.post('/api/buy-cable', async (req, res) => {
    const targetPhone = getRequestPhone(req);
    if (!targetPhone) {
        return res.json({ success: false, message: 'Please log in first.' });
    }

    const { provider, cardNo, phone, customerName, baseAmount, planName, pin } = req.body || {};
    const cleanProvider = String(provider || '').trim().toLowerCase();
    const cleanCardNo = String(cardNo || '').trim();
    const cleanRecipientPhone = String(phone || targetPhone).trim();
    const cleanCustomerName = String(customerName || '').trim();
    const cleanPin = String(pin || '').trim();
    const basePrice = Number(baseAmount);

    if (!VALID_CABLE_PROVIDERS.includes(cleanProvider)) {
        return res.json({ success: false, message: 'Invalid Cable TV provider selected.' });
    }
    if (!cleanCardNo || cleanCardNo.length < 8) {
        return res.json({ success: false, message: 'Valid Smartcard / IUC number is required.' });
    }
    if (!cleanCustomerName) {
        return res.json({ success: false, message: 'Please verify the smartcard / IUC number first.' });
    }
    if (!basePrice || basePrice < 500) {
        return res.json({ success: false, message: 'Please select a valid Cable TV bouquet.' });
    }

    const totalCharge = Number((basePrice + CABLE_PROFIT_MARGIN).toFixed(2));
    const bigisubPin = String(process.env.BIGISUB_ACCOUNT_PIN || process.env.BIGISUB_PIN || '').trim();

    try {
        const userRes = await turso.execute({
            sql: 'SELECT * FROM users WHERE phone = ?',
            args: [targetPhone]
        });
        const user = userRes.rows[0];

        if (!user) {
            return res.json({ success: false, message: 'User session not found.' });
        }
        if (cleanPin !== String(user.pin)) {
            return res.json({ success: false, message: 'Incorrect transaction PIN.' });
        }
        if (Number(user.walletBalance || 0) < totalCharge) {
            return res.json({ success: false, message: 'Insufficient wallet balance. Please fund your wallet.' });
        }

        const bigisubRes = await axios.post(
            'https://api.bigisub.ng/api/v2/vtu/cable/purchase/',
            {
                cable_type: cleanProvider,
                card_no: cleanCardNo,
                phone_number: cleanRecipientPhone,
                amount: basePrice,
                Customer: cleanCustomerName,
                pin: bigisubPin || cleanPin
            },
            { headers: getBigisubHeaders() }
        );

        const bigisubData = bigisubRes.data || {};
        if (bigisubData.success === false) {
            return res.json({
                success: false,
                message: bigisubData.message || 'Cable TV subscription failed.'
            });
        }

        const newBalance = Number((Number(user.walletBalance || 0) - totalCharge).toFixed(2));
        const newTotalSpent = Number((Number(user.totalSpent || 0) + totalCharge).toFixed(2));

        await turso.execute({
            sql: 'UPDATE users SET walletBalance = ?, totalSpent = ? WHERE phone = ?',
            args: [newBalance, newTotalSpent, targetPhone]
        });

        const txData = bigisubData.data || {};
        const ref = txData.reference || txData.transaction_id || bigisubData.reference || 'N/A';

        return res.json({
            success: true,
            message: `${planName || cleanProvider.toUpperCase()} activated for ${cleanCustomerName} (${cleanCardNo})!`,
            newBalance,
            totalSpent: newTotalSpent,
            reference: ref
        });
    } catch (err) {
        console.error('Cable purchase error:', err.message, err.response?.data || '');
        const apiMsg = err.response?.data?.message;
        return res.json({
            success: false,
            message: apiMsg || 'Cable TV purchase failed. Please try again.'
        });
    }
});

// Electricity Distribution Companies (DisCos)
const ELECTRICITY_PROVIDERS = [
    { code: 'aba-electric', name: 'Aba Electric (ABEDC)', minPrepaid: 500, minPostpaid: 500 },
    { code: 'abuja-electric', name: 'Abuja Electricity Distribution (AEDC)', minPrepaid: 1000, minPostpaid: 1000 },
    { code: 'benin-electric', name: 'Benin Electricity (BEDC)', minPrepaid: 1000, minPostpaid: 500 },
    { code: 'eko-electric', name: 'Eko Electric (EKEDC)', minPrepaid: 1000, minPostpaid: 500 },
    { code: 'enugu-electric', name: 'Enugu Electric (EEDC)', minPrepaid: 500, minPostpaid: 500 },
    { code: 'ibadan-electric', name: 'IBEDC - Ibadan Electric', minPrepaid: 2000, minPostpaid: 2000 },
    { code: 'ikeja-electric', name: 'Ikeja Electric (IKEDC)', minPrepaid: 1000, minPostpaid: 500 },
    { code: 'jos-electric', name: 'Jos Electric (JED)', minPrepaid: 1000, minPostpaid: 500 },
    { code: 'kaduna-electric', name: 'Kaduna Electric (KAEDCO)', minPrepaid: 1200, minPostpaid: 500 },
    { code: 'kano-electric', name: 'KEDCO - Kano Electric', minPrepaid: 500, minPostpaid: 500 },
    { code: 'portharcourt-electric', name: 'PHED - Port Harcourt Electric', minPrepaid: 500, minPostpaid: 500 },
    { code: 'yola-electric', name: 'Yola Electric Disco (YEDC)', minPrepaid: 500, minPostpaid: 500 }
];

// Fetch live electricity providers (with fallback to known DisCos)
app.get('/api/electricity-providers', async (_req, res) => {
    try {
        const response = await axios.get(
            'https://api.bigisub.ng/api/v2/bills/electricity/providers/',
            { headers: getBigisubHeaders() }
        );
        const rawList = response.data && response.data.data && Array.isArray(response.data.data.providers)
            ? response.data.data.providers
            : (Array.isArray(response.data && response.data.data) ? response.data.data : []);

        if (rawList.length > 0) {
            const providers = rawList.map(p => ({
                code: String(p.code || '').trim(),
                name: String(p.name || p.description || p.code || 'Disco').trim(),
                minPrepaid: Number(p.min_amount || 500),
                minPostpaid: Number(p.min_postpaid || p.min_amount || 500)
            })).filter(p => p.code);
            return res.json({ success: true, providers });
        }
    } catch (err) {
        console.warn('Electricity providers fallback:', err.message);
    }

    return res.json({ success: true, providers: ELECTRICITY_PROVIDERS });
});

// Verify electricity meter before payment
app.post('/api/verify-meter', async (req, res) => {
    const { company, meterNo, meterType } = req.body || {};
    const cleanCompany = String(company || '').trim().toLowerCase();
    const cleanMeterNo = String(meterNo || '').trim();
    const cleanMeterType = String(meterType || 'prepaid').trim().toLowerCase();

    if (!cleanCompany) {
        return res.status(400).json({ success: false, message: 'Please select an electricity provider.' });
    }
    if (!cleanMeterNo || cleanMeterNo.length < 6) {
        return res.status(400).json({ success: false, message: 'Please enter a valid meter number.' });
    }
    if (!['prepaid', 'postpaid'].includes(cleanMeterType)) {
        return res.status(400).json({ success: false, message: 'Meter type must be prepaid or postpaid.' });
    }

    try {
        const response = await axios.post(
            'https://api.bigisub.ng/api/v2/bills/electricity/verify/',
            {
                company: cleanCompany,
                meter_no: cleanMeterNo,
                meter_type: cleanMeterType
            },
            { headers: getBigisubHeaders() }
        );

        const body = response.data || {};
        const info = body.data || body;
        const customerName = String(info.customer_name || info.Customer_name || info.name || '').trim();

        if (body.success === false || !customerName) {
            return res.status(400).json({
                success: false,
                message: body.message || 'Meter number could not be verified.'
            });
        }

        return res.json({
            success: true,
            customerName,
            customerAddress: String(info.customer_address || info.Customer_address || '').trim(),
            meterNumber: String(info.meter_number || cleanMeterNo),
            meterType: String(info.meter_type || cleanMeterType),
            disco: String(info.disco || cleanCompany)
        });
    } catch (err) {
        console.error('Meter verify error:', err.message, err.response?.data || '');
        const apiMsg = err.response?.data?.message;
        return res.status(400).json({
            success: false,
            message: apiMsg || 'Unable to verify meter number right now.'
        });
    }
});

// Pay electricity bill & retrieve prepaid token
app.post('/api/buy-electricity', async (req, res) => {
    const targetPhone = getRequestPhone(req);
    if (!targetPhone) {
        return res.json({ success: false, message: 'Please log in first.' });
    }

    const { company, meterNo, meterType, phone, amount, customerName, customerAddress, pin } = req.body || {};
    const cleanCompany = String(company || '').trim().toLowerCase();
    const cleanMeterNo = String(meterNo || '').trim();
    const cleanMeterType = String(meterType || 'prepaid').trim().toLowerCase();
    const cleanRecipientPhone = String(phone || targetPhone).trim();
    const cleanCustomerName = String(customerName || '').trim();
    const cleanCustomerAddress = String(customerAddress || '').trim();
    const cleanPin = String(pin || '').trim();
    const billAmount = Number(amount);

    if (!cleanCompany || !cleanMeterNo || !['prepaid', 'postpaid'].includes(cleanMeterType)) {
        return res.json({ success: false, message: 'Please complete provider, meter type, and meter number.' });
    }
    if (!cleanCustomerName) {
        return res.json({ success: false, message: 'Please verify the meter number first.' });
    }
    if (!billAmount || billAmount < 500) {
        return res.json({ success: false, message: 'Enter a valid electricity amount (minimum ₦500).' });
    }

    const totalCharge = Number((billAmount + ELECTRICITY_PROFIT_MARGIN).toFixed(2));
    const bigisubPin = String(process.env.BIGISUB_ACCOUNT_PIN || process.env.BIGISUB_PIN || '').trim();

    try {
        const userRes = await turso.execute({
            sql: 'SELECT * FROM users WHERE phone = ?',
            args: [targetPhone]
        });
        const user = userRes.rows[0];

        if (!user) {
            return res.json({ success: false, message: 'User session not found.' });
        }
        if (cleanPin !== String(user.pin)) {
            return res.json({ success: false, message: 'Incorrect transaction PIN.' });
        }
        if (Number(user.walletBalance || 0) < totalCharge) {
            return res.json({ success: false, message: 'Insufficient wallet balance. Please fund your wallet.' });
        }

        const payload = {
            company: cleanCompany,
            meter_no: cleanMeterNo,
            meter_type: cleanMeterType,
            phone_number: cleanRecipientPhone,
            amount: billAmount,
            Customer_name: cleanCustomerName,
            pin: bigisubPin || cleanPin
        };
        if (cleanCustomerAddress) {
            payload.Customer_address = cleanCustomerAddress;
        }

        const bigisubRes = await axios.post(
            'https://api.bigisub.ng/api/v2/bills/electricity/pay/',
            payload,
            { headers: getBigisubHeaders() }
        );

        const bigisubData = bigisubRes.data || {};
        if (bigisubData.success === false) {
            return res.json({
                success: false,
                message: bigisubData.message || 'Electricity bill payment failed.'
            });
        }

        const newBalance = Number((Number(user.walletBalance || 0) - totalCharge).toFixed(2));
        const newTotalSpent = Number((Number(user.totalSpent || 0) + totalCharge).toFixed(2));

        await turso.execute({
            sql: 'UPDATE users SET walletBalance = ?, totalSpent = ? WHERE phone = ?',
            args: [newBalance, newTotalSpent, targetPhone]
        });

        const txData = bigisubData.data || {};
        const token = txData.token || bigisubData.token || null;
        const units = txData.units || bigisubData.units || null;
        const ref = txData.reference || txData.transaction_id || bigisubData.reference || 'N/A';

        return res.json({
            success: true,
            message: `Electricity payment successful for ${cleanCustomerName} (${cleanMeterNo})!`,
            token,
            units,
            newBalance,
            totalSpent: newTotalSpent,
            reference: ref
        });
    } catch (err) {
        console.error('Electricity payment error:', err.message, err.response?.data || '');
        const apiMsg = err.response?.data?.message;
        return res.json({
            success: false,
            message: apiMsg || 'Electricity payment failed. Please try again.'
        });
    }
});
                      // ==========================================
// ₦5,000 SPEND VIP TELEGRAM REWARD CHECK
// ==========================================
app.get('/api/vip-reward', async (req, res) => {
    const targetPhone = getRequestPhone(req);
    if (!targetPhone) {
        return res.json({ success: false, message: 'Please log in first.' });
    }

    try {
        const result = await turso.execute({
            sql: 'SELECT totalSpent FROM users WHERE phone = ?',
            args: [targetPhone]
        });
        const row = result.rows[0];
        if (!row) {
            return res.json({ success: false, message: 'User session not found.' });
        }

        const spent = Number(row.totalSpent || 0);
        const unlocked = spent >= VIP_SPEND_THRESHOLD;
        const remaining = Math.max(0, Number((VIP_SPEND_THRESHOLD - spent).toFixed(2)));
        const inviteLink = String(process.env.TELEGRAM_VIP_LINK || '').trim();

        return res.json({
            success: true,
            unlocked,
            totalSpent: spent,
            threshold: VIP_SPEND_THRESHOLD,
            remaining,
            inviteLink: unlocked ? inviteLink : null,
            message: unlocked
                ? 'VIP Telegram reward unlocked!'
                : `Spend ₦${remaining.toLocaleString()} more to unlock the VIP Telegram channel.`
        });
    } catch (err) {
        console.error('VIP reward check error:', err.message);
        return res.json({ success: false, message: 'Could not verify VIP reward status.' });
    }
});

// ==========================================
// BIGISUB WEBHOOK (HMAC-SHA256 + IDEMPOTENCY)
// ==========================================
app.post('/api/bigisub-webhook', (req, res) => {
    try {
        const secret = String(process.env.BIGISUB_WEBHOOK_SECRET || '').trim();
        const timestamp = String(req.headers['x-timestamp'] || '').trim();
        const signature = String(req.headers['x-signature'] || '').trim();

        if (secret && signature) {
            const payloadStr = req.rawBody || JSON.stringify(req.body || {});
            const signedPayload = timestamp ? `${timestamp}.${payloadStr}` : payloadStr;
            const expectedHex = crypto
                .createHmac('sha256', secret)
                .update(signedPayload)
                .digest('hex');

            const sigBuf = Buffer.from(signature, 'utf8');
            const expBuf = Buffer.from(expectedHex, 'utf8');
            if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
                return res.status(401).json({ success: false, message: 'Invalid webhook signature.' });
            }
        }

        const body = req.body || {};
        const ref = String(body.reference || body.transaction_id || body.id || '').trim();
        if (ref && processedWebhookRefs.has(ref)) {
            return res.status(200).json({ success: true, duplicate: true });
        }
        if (ref) {
            processedWebhookRefs.add(ref);
        }

        console.log('[BIGISUB WEBHOOK RECEIVED]', { ref: ref || 'N/A', status: body.status || 'unknown' });
        return res.status(200).json({ success: true });
    } catch (err) {
        console.error('Bigisub webhook error:', err.message);
        return res.status(500).json({ success: false, message: 'Webhook processing error.' });
    }
});

// ==========================================
// AUTH FLOW: GOOGLE, RESEND OTP & LOGIN
// ==========================================

// 1. Google Sign-In / Sign-Up Authorization
app.post('/api/auth/google', async (req, res) => {
    const { credential } = req.body || {};
    if (!credential) {
        return res.status(400).json({ success: false, message: 'Missing Google credential token.' });
    }

    try {
        const googleRes = await axios.get(
            `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`
        );
        const payload = googleRes.data;

        if (process.env.GOOGLE_CLIENT_ID && payload.aud !== process.env.GOOGLE_CLIENT_ID.trim()) {
            return res.status(401).json({ success: false, message: 'Invalid Google Client ID.' });
        }

        const googleId = payload.sub;
        const email = String(payload.email || '').trim().toLowerCase();
        const name = payload.name || email.split('@')[0] || 'User';

        const existingRes = await turso.execute({
            sql: 'SELECT * FROM users WHERE googleId = ? OR LOWER(email) = ?',
            args: [googleId, email]
        });
        let user = existingRes.rows[0];

        if (!user) {
            await turso.execute({
                sql: 'INSERT INTO users (name, email, googleId, walletBalance, isVerified, emailVerified) VALUES (?, ?, ?, 0, 1, 1)',
                args: [name, email, googleId]
            });
            const newRes = await turso.execute({
                sql: 'SELECT * FROM users WHERE LOWER(email) = ?',
                args: [email]
            });
            user = newRes.rows[0];
        } else if (!user.googleId) {
            await turso.execute({
                sql: 'UPDATE users SET googleId = ?, emailVerified = 1 WHERE id = ?',
                args: [googleId, user.id]
            });
        }

        if (user && user.phone) {
            activeUserPhone = user.phone;
        }

        const needsPhoneSetup = !user.phone || !user.pin;
        return res.json({
            success: true,
            needsPhoneSetup,
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                phone: user.phone || null,
                walletBalance: Number(user.walletBalance || 0)
            }
        });
    } catch (err) {
        console.error('Google auth error:', err.message, err.response?.data || '');
        return res.status(401).json({ success: false, message: 'Google authorization failed.' });
    }
});

// 2. Send Email Verification OTP via Resend API
app.post('/api/auth/email/send-otp', async (req, res) => {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    const name = String((req.body && req.body.name) || '').trim();

    if (!email || !email.includes('@')) {
        return res.status(400).json({ success: false, message: 'Please enter a valid email address.' });
    }

    const otpCode = Math.floor(100000 + Math.random() * 900000).toString();

    try {
        const existingRes = await turso.execute({
            sql: 'SELECT * FROM users WHERE LOWER(email) = ?',
            args: [email]
        });
        const existingUser = existingRes.rows[0];

        if (existingUser) {
            await turso.execute({
                sql: "UPDATE users SET verificationCode = ?, name = COALESCE(NULLIF(?, ''), name) WHERE id = ?",
                args: [otpCode, name, existingUser.id]
            });
        } else {
            await turso.execute({
                sql: 'INSERT INTO users (name, email, walletBalance, isVerified, emailVerified, verificationCode) VALUES (?, ?, 0, 0, 0, ?)',
                args: [name || email.split('@')[0], email, otpCode]
            });
        }

        const resendKey = String(process.env.RESEND_API_KEY || '').trim();
        const fromEmail = String(process.env.RESEND_FROM_EMAIL || 'noreply@usesub.com.ng').trim();

        if (!resendKey) {
            console.log(`[RESEND NOT SET - DEV OTP] Code for ${email}: ${otpCode}`);
            return res.json({
                success: true,
                message: 'Verification code generated (set RESEND_API_KEY in Render to deliver live emails).'
            });
        }

        await axios.post(
            'https://api.resend.com/emails',
            {
                from: fromEmail,
                to: [email],
                subject: 'Your USEsub Verification Code',
                html: `<div style="font-family:sans-serif;padding:20px;">
                         <h2>Verify Your USEsub Email</h2>
                         <p>Your 6-digit verification code is:</p>
                         <h1 style="letter-spacing:4px;color:#16a34a;">${otpCode}</h1>
                         <p>Enter this code on USEsub to continue setting up your VTU account.</p>
                       </div>`
            },
            {
                headers: {
                    Authorization: `Bearer ${resendKey}`,
                    'Content-Type': 'application/json'
                }
            }
        );

        return res.json({
            success: true,
            message: `Verification code sent directly to ${email}!`
        });
    } catch (err) {
        console.error('Resend email OTP error:', err.message, err.response?.data || '');
        return res.status(500).json({ success: false, message: 'Failed to send verification email.' });
    }
});

// 3. Verify Email OTP Code
app.post('/api/auth/email/verify-otp', async (req, res) => {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    const code = String((req.body && req.body.code) || '').trim();

    if (!email || !code) {
        return res.status(400).json({ success: false, message: 'Email and verification code are required.' });
    }

    try {
        const result = await turso.execute({
            sql: 'SELECT * FROM users WHERE LOWER(email) = ?',
            args: [email]
        });
        const user = result.rows[0];

        if (!user || String(user.verificationCode) !== code) {
            return res.status(400).json({ success: false, message: 'Invalid verification code.' });
        }

        await turso.execute({
            sql: 'UPDATE users SET emailVerified = 1, verificationCode = NULL WHERE id = ?',
            args: [user.id]
        });

        if (user.phone) {
            activeUserPhone = user.phone;
        }

        const needsPhoneSetup = !user.phone || !user.pin;
        return res.json({
            success: true,
            needsPhoneSetup,
            message: 'Email verified successfully!',
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                phone: user.phone || null,
                walletBalance: Number(user.walletBalance || 0)
            }
        });
    } catch (err) {
        console.error('Verify email OTP error:', err.message);
        return res.status(500).json({ success: false, message: 'Error verifying email code.' });
    }
});

// 4. Complete Phone Number & 4-Digit PIN Setup (After Google or Email Verification)
app.post('/api/auth/complete-phone', async (req, res) => {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    const cleanPhone = String((req.body && req.body.phone) || '').trim();
    const cleanPin = String((req.body && req.body.pin) || '').trim();

    if (!email || cleanPhone.length < 10 || cleanPin.length < 4) {
        return res.status(400).json({ success: false, message: 'Enter a valid email, phone number, and 4-digit PIN.' });
    }

    try {
        const phoneCheck = await turso.execute({
            sql: 'SELECT * FROM users WHERE phone = ? AND (email IS NULL OR LOWER(email) != ?)',
            args: [cleanPhone, email]
        });
        if (phoneCheck.rows[0]) {
            return res.status(400).json({ success: false, message: 'This phone number is already linked to another account.' });
        }

        await turso.execute({
            sql: 'UPDATE users SET phone = ?, pin = ?, isVerified = 1 WHERE LOWER(email) = ?',
            args: [cleanPhone, cleanPin, email]
        });

        const updatedRes = await turso.execute({
            sql: 'SELECT * FROM users WHERE LOWER(email) = ?',
            args: [email]
        });
        const user = updatedRes.rows[0];

        if (!user) {
            return res.status(404).json({ success: false, message: 'Account not found. Please sign up first.' });
        }

        activeUserPhone = cleanPhone;
        return res.json({
            success: true,
            message: 'Account registration completed!',
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                phone: user.phone,
                walletBalance: Number(user.walletBalance || 0)
            }
        });
    } catch (err) {
        console.error('Complete phone setup error:', err.message);
        return res.status(500).json({ success: false, message: 'Failed to save phone number and PIN.' });
    }
});

// 5. Easy Returning User Login (Email or Phone + 4-Digit PIN)
app.post('/api/auth/login', async (req, res) => {
    const identifier = String((req.body && req.body.identifier) || '').trim().toLowerCase();
    const cleanPin = String((req.body && req.body.pin) || '').trim();

    if (!identifier || !cleanPin) {
        return res.status(400).json({ success: false, message: 'Enter your email or phone number and PIN.' });
    }

    try {
        const result = await turso.execute({
            sql: 'SELECT * FROM users WHERE LOWER(email) = ? OR phone = ?',
            args: [identifier, identifier]
        });
        const user = result.rows[0];

        if (!user) {
            return res.status(404).json({ success: false, message: 'Account not found. Please sign up first.' });
        }

        if (String(user.pin) !== cleanPin) {
            return res.status(401).json({ success: false, message: 'Incorrect PIN. Please try again.' });
        }

        if (user.phone) {
            activeUserPhone = user.phone;
        }

        return res.json({
            success: true,
            needsPhoneSetup: !user.phone,
            message: 'Welcome back!',
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                phone: user.phone || null,
                walletBalance: Number(user.walletBalance || 0)
            }
        });
    } catch (err) {
        console.error('Login error:', err.message);
        return res.status(500).json({ success: false, message: 'Server error during login.' });
    }
});

// 6. Recognize Returning User Session (Auto-sync profile & wallet balance)
app.post('/api/auth/session', async (req, res) => {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    const phone = String((req.body && req.body.phone) || '').trim();

    if (!email && !phone) {
        return res.status(400).json({ success: false, message: 'No session identifier provided.' });
    }

    try {
        const result = await turso.execute({
            sql: "SELECT * FROM users WHERE (email IS NOT NULL AND email != '' AND LOWER(email) = ?) OR (phone IS NOT NULL AND phone != '' AND phone = ?) LIMIT 1",
            args: [email, phone]
        });
        const user = result.rows[0];

        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        if (user.phone) {
            activeUserPhone = user.phone;
        }

        return res.json({
            success: true,
            needsPhoneSetup: !user.phone || !user.pin,
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                phone: user.phone || null,
                walletBalance: Number(user.walletBalance || 0),
                totalSpent: Number(user.totalSpent || 0)
            }
        });
    } catch (err) {
        console.error('Session check error:', err.message);
        return res.status(500).json({ success: false, message: 'Failed to restore session.' });
    }
});
// SMSPool pricing config (override anytime in Render Environment Variables)
const SMS_MARKUP_PERCENT = 0.50; // +50% markup
const SMS_FX_RATE_NGN = Number(process.env.SMS_FX_RATE_NGN || 1500);

// 1. Check live price, add +50%, deduct wallet, buy number
app.post('/api/sms-buy', async (req, res) => {
  const userPhone = getRequestPhone(req);
  const { country, service } = req.body || {};
  const apiKey = process.env.SMSPOOL_API_KEY;

  if (!apiKey) return res.status(500).json({ success: false, message: 'Missing SMSPOOL_API_KEY' });
  if (!userPhone || !country || !service) {
    return res.status(400).json({ success: false, message: 'Please log in and select a country and service.' });
  }

  try {
    // A. Look up live price from SMSPool
    const priceForm = new URLSearchParams({ key: apiKey, country, service });
    const priceRes = await fetch('https://api.smspool.net/request/price', { method: 'POST', body: priceForm });
    const priceData = await priceRes.json();
    const wholesaleUsd = Number(priceData.price || priceData.high_price || 0);

    if (!wholesaleUsd || wholesaleUsd <= 0) {
      return res.status(400).json({ success: false, message: 'Service currently out of stock or unavailable.' });
    }

    // B. Calculate retail NGN price with +50% markup (rounded up to nearest ₦50)
    const rawNgn = wholesaleUsd * SMS_FX_RATE_NGN * (1 + SMS_MARKUP_PERCENT);
    const chargedNgn = Math.ceil(rawNgn / 50) * 50;

    // C. Check user wallet balance in Turso
    const userResult = await turso.execute({
      sql: 'SELECT walletBalance FROM users WHERE phone = ?',
      args: [userPhone]
    });
    const user = userResult.rows[0];
    if (!user) return res.status(404).json({ success: false, message: 'User account not found.' });

    const balance = Number(user.walletBalance || 0);
    if (balance < chargedNgn) {
      return res.status(400).json({
        success: false,
        message: `Insufficient balance. Need ₦${chargedNgn.toLocaleString()}, you have ₦${balance.toLocaleString()}.`
      });
    }

    // D. Deduct wallet BEFORE calling SMSPool
    await turso.execute({
      sql: 'UPDATE users SET walletBalance = walletBalance - ? WHERE phone = ?',
      args: [chargedNgn, userPhone]
    });

    // E. Purchase the virtual number (with max_price protection)
    const buyForm = new URLSearchParams({
      key: apiKey,
      country,
      service,
      max_price: String(wholesaleUsd)
    });
    const buyRes = await fetch('https://api.smspool.net/purchase/sms', { method: 'POST', body: buyForm });
    const data = await buyRes.json();

    // F. If SMSPool failed, refund user immediately
    if (Number(data.success) !== 1 || !data.order_id) {
      await turso.execute({
        sql: 'UPDATE users SET walletBalance = walletBalance + ? WHERE phone = ?',
        args: [chargedNgn, userPhone]
      });
      return res.status(400).json({
        success: false,
        message: data.message || 'Number unavailable right now. Your wallet was refunded.'
      });
    }

    // G. Save order in Turso
    await turso.execute({
      sql: `INSERT INTO sms_orders (order_id, user_phone, country, service, number, wholesale_usd, charged_ngn, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
      args: [data.order_id, userPhone, String(country), String(service), String(data.number || ''), wholesaleUsd, chargedNgn]
    });

    return res.status(200).json({
      success: 1,
      order_id: data.order_id,
      number: data.number,
      expires_in: data.expires_in,
      charged_ngn: chargedNgn
    });
  } catch (err) {
    console.error('SMS buy error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to purchase number.' });
  }
});

// 3. Cancel & auto-refund ONLY once if SMSPool confirms cancellation
app.post('/api/sms-cancel', async (req, res) => {
  const { order_id } = req.body || {};
  const apiKey = process.env.SMSPOOL_API_KEY;
  if (!order_id) return res.status(400).json({ success: 0, message: 'Missing order_id' });

  try {
    const orderRes = await turso.execute({
      sql: 'SELECT * FROM sms_orders WHERE order_id = ?',
      args: [order_id]
    });
    const order = orderRes.rows[0];
    if (!order) return res.status(404).json({ success: 0, message: 'Order not found.' });
    if (order.status === 'refunded') {
      return res.status(200).json({ success: 1, message: 'Order already refunded.' });
    }

    const formData = new URLSearchParams({ key: apiKey, orderid: order_id });
    const response = await fetch('https://api.smspool.net/sms/cancel', { method: 'POST', body: formData });
    const data = await response.json();

    if (Number(data.success) === 1) {
      await turso.execute({
        sql: "UPDATE sms_orders SET status = 'refunded' WHERE order_id = ? AND status != 'refunded'",
        args: [order_id]
      });
      await turso.execute({
        sql: 'UPDATE users SET walletBalance = walletBalance + ? WHERE phone = ?',
        args: [Number(order.charged_ngn), order.user_phone]
      });
    }

    return res.status(200).json(data);
  } catch (err) {
    console.error('SMS cancel error:', err.message);
    return res.status(500).json({ success: 0, message: 'Failed to cancel order.' });
  }
});

let smsCatalogCache = { countries: null, services: null, expiresAt: 0 };

app.get('/api/sms-catalog', async (req, res) => {
  const apiKey = process.env.SMSPOOL_API_KEY;
  if (!apiKey) return res.status(500).json({ success: false, message: 'Missing SMSPOOL_API_KEY' });

  try {
    const now = Date.now();
    if (!smsCatalogCache.countries || !smsCatalogCache.services || now > smsCatalogCache.expiresAt) {
      const [cRes, sRes] = await Promise.all([
        fetch(`https://api.smspool.net/country/retrieve_all?key=${encodeURIComponent(apiKey)}`),
        fetch(`https://api.smspool.net/service/retrieve_all?key=${encodeURIComponent(apiKey)}`)
      ]);
      smsCatalogCache = {
        countries: await cRes.json(),
        services: await sRes.json(),
        expiresAt: now + 60 * 60 * 1000
      };
    }
    return res.json({
      success: true,
      countries: smsCatalogCache.countries,
      services: smsCatalogCache.services
    });
  } catch (err) {
    console.error('SMS catalog error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load SMS catalog.' });
  }
});

app.post('/api/sms-quote', async (req, res) => {
  const { country, service, pool } = req.body || {};
  const apiKey = process.env.SMSPOOL_API_KEY;
  if (!apiKey || !country || !service) {
    return res.status(400).json({ success: false, available: false, message: 'Country and service are required.' });
  }

  try {
    const params = new URLSearchParams({
      key: apiKey,
      country: String(country),
      service: String(service)
    });
    if (pool) params.set('pool', String(pool));

    const r = await fetch('https://api.smspool.net/request/price', { method: 'POST', body: params });
    const d = await r.json();
    const wholesaleUsd = Number(d?.price ?? d?.high_price ?? 0);
    if (!Number.isFinite(wholesaleUsd) || wholesaleUsd <= 0) {
      return res.json({ success: false, available: false, message: 'Currently unavailable for this selection.' });
    }

    const fxRate = Number(process.env.SMS_FX_RATE_NGN || SMS_FX_RATE_NGN || 1550);
    const rawNgn = wholesaleUsd * fxRate * (1 + SMS_MARKUP_PERCENT);
    const retailNgn = Math.ceil(rawNgn / 50) * 50;

    return res.json({
      success: true,
      available: true,
      retail_ngn: retailNgn,
      wholesale_usd: wholesaleUsd
    });
  } catch (err) {
    console.error('SMS quote error:', err.message);
    return res.status(500).json({ success: false, available: false, message: 'Could not check price.' });
  }
});

app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});
            
