
// ============================================================
// CLASSROOM ATTENDANCE MANAGEMENT SYSTEM
// Node.js backend - Zero external dependencies
//
// Features:
// 1. Teacher and student registration/login
// 2. Group and student roster management
// 3. GPS-based attendance verification
// 4. Bluetooth BLE proximity verification
// 5. Individual attendance codes
// 6. Automatic code expiration
// 7. One-time attendance codes
// 8. Duplicate attendance prevention
// 9. Automatic attendance scheduling
// 10. Teacher attendance reports
//
// Run: node server.js
// ============================================================

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---------------- CONFIGURATION ----------------

const PORT = process.env.PORT || 3000;

const DBFILE = path.join(
    process.env.DATA_DIR || __dirname,
    'data.json'
);

// Location report must be recent
const FRESH_MS = 15000;

// Bluetooth scan must be recent
const BLE_FRESH_MS = 10000;

// Classroom Bluetooth beacon ID
const BLE_BEACON_ID = (
    process.env.BLE_BEACON_ID || ''
).trim().toLowerCase();

// Minimum Bluetooth signal strength
const BLE_MIN_RSSI = Number(
    process.env.BLE_MIN_RSSI || -65
);

// Default attendance radius
const DEFAULT_RADIUS = 2;

// Default code expiration: 60 seconds
const DEFAULT_MINUTES = 1;

// ---------------- DATABASE ----------------

let db = {
    users: [],
    groups: [],
    rounds: [],
    attendance: []
};

try {
    db = JSON.parse(fs.readFileSync(DBFILE, 'utf8'));

    db.users ||= [];
    db.groups ||= [];
    db.rounds ||= [];
    db.attendance ||= [];

} catch (error) {
    console.log('Creating new attendance database');
}

const save = () => {
    fs.writeFile(
        DBFILE,
        JSON.stringify(db, null, 2),
        error => {
            if (error) console.error('Database save error:', error);
        }
    );
};

// ---------------- HELPER FUNCTIONS ----------------

const uid = () =>
    crypto.randomBytes(6).toString('hex');

const today = () =>
    new Date().toLocaleDateString('en-CA');

const hash = (password, salt) =>
    crypto.scryptSync(password, salt, 32).toString('hex');

const tokens = new Map();
const beats = new Map();
const clients = new Map();

// Generate a random six-digit code
const newCode = () =>
    String(
        crypto.randomInt(0, 1000000)
    ).padStart(6, '0');

// Public user information
const pub = user => ({
    id: user.id,
    name: user.name,
    role: user.role
});

// Calculate distance between two GPS coordinates
const meters = (a, b) => {

    const R = 6371000;

    const toRad = x => x * Math.PI / 180;

    const dLat = toRad(b.lat - a.lat);
    const dLng = toRad(b.lng - a.lng);

    const value =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(a.lat)) *
        Math.cos(toRad(b.lat)) *
        Math.sin(dLng / 2) ** 2;

    return 2 * R * Math.asin(
        Math.sqrt(
            Math.min(1, value)
        )
    );
};

// Get client IP address
const ipOf = req => {

    return (
        req.headers['x-forwarded-for'] ||
        req.socket.remoteAddress ||
        ''
    )
    .split(',')[0]
    .trim()
    .replace('::ffff:', '');

};

// Send real-time notifications
const push = (userId, event, data) => {

    const connections = clients.get(userId) || new Set();

    connections.forEach(response => {

        if (!response.destroyed) {

            response.write(
                `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
            );

        }

    });

};

// ---------------- ERROR HANDLING ----------------

class Err extends Error {

    constructor(code, message) {

        super(message);

        this.c = code;

    }

}

const need = (condition, code, message) => {

    if (!condition) {
        throw new Err(code, message);
    }

};

// ---------------- ROUTE SYSTEM ----------------

const routes = [];

const route = (method, routePath, callback) => {

    const regex = new RegExp(
        '^' +
        routePath.replace(
            /:(\w+)/g,
            '(?<$1>[^/]+)'
        ) +
        '$'
    );

    routes.push([
        method,
        regex,
        callback
    ]);

};

// ---------------- ACCESS CONTROL ----------------

const myGroup = (context, role) => {

    const group = db.groups.find(
        g => g.id === context.p.id
    );

    need(group, 404, 'Group not found');

    need(
        role === 'teacher'
            ? group.teacherId === context.u.id
            : group.members.includes(context.u.id),

        403,
        'Not allowed'
    );

    return group;

};

const teacherOnly = c =>
    need(c.u.role === 'teacher', 403, 'Teachers only');

const studentOnly = c =>
    need(c.u.role === 'student', 403, 'Students only');

// ---------------- REGISTRATION ----------------

const login = user => {

    const token = crypto.randomBytes(24).toString('hex');

    tokens.set(token, user.id);

    return {
        token,
        user: pub(user)
    };

};

route('POST', '/api/register', c => {

    const { name, password, role } = c.b;

    need(
        typeof name === 'string' &&
        name.trim().length > 0 &&
        typeof password === 'string' &&
        password.length >= 4 &&
        ['teacher', 'student'].includes(role),

        400,
        'Name, role and a 4+ character password are required'
    );

    need(
        !db.users.find(
            u => u.name.toLowerCase() === name.trim().toLowerCase()
        ),

        409,
        'That name is already taken'
    );

    const salt = crypto.randomBytes(8).toString('hex');

    const user = {

        id: uid(),

        name: name.trim(),

        role,

        salt,

        pw: hash(password, salt)

    };

    db.users.push(user);

    save();

    return login(user);

});

// ---------------- LOGIN ----------------

route('POST', '/api/login', c => {

    const name = String(c.b.name || '').trim();

    const password = String(c.b.password || '');

    const user = db.users.find(
        u => u.name.toLowerCase() === name.toLowerCase()
    );

    need(
        user &&
        user.pw === hash(password, user.salt),

        401,
        'Wrong name or password'
    );

    return login(user);

});

route('GET', '/api/me', c => pub(c.u));

// ---------------- GROUP MANAGEMENT ----------------

route('POST', '/api/groups', c => {

    teacherOnly(c);

    need(
        typeof c.b.name === 'string' &&
        c.b.name.trim(),
        400,
        'Group name required'
    );

    const group = {

        id: uid(),

        name: c.b.name.trim(),

        joinCode: crypto.randomBytes(3)
            .toString('hex')
            .toUpperCase(),

        teacherId: c.u.id,

        members: []

    };

    db.groups.push(group);

    save();

    return group;

});

// ---------------- STUDENT JOIN GROUP ----------------

route('POST', '/api/groups/join', c => {

    studentOnly(c);

    const group = db.groups.find(
        g => g.joinCode ===
        String(c.b.joinCode || '').trim().toUpperCase()
    );

    need(group, 404, 'No group has that join code');

    if (group.members.includes(c.u.id)) {

        return {
            id: group.id,
            name: group.name
        };

    }

    need(
        group.joinOpenUntil &&
        Date.now() < group.joinOpenUntil,

        403,
        'Joining is closed'
    );

    const entry = (group.roster || []).find(
        e =>
            e.pin ===
            String(c.b.pin || '').trim().toUpperCase() &&
            !e.studentId
    );

    need(
        entry,
        403,
        'Invalid personal student code'
    );

    entry.studentId = c.u.id;

    group.members.push(c.u.id);

    save();

    push(
        group.teacherId,
        'attendance',
        { groupId: group.id }
    );

    return {
        id: group.id,
        name: group.name
    };

});

// ---------------- GROUP JOIN WINDOW ----------------

route('POST', '/api/groups/:id/join-window', c => {

    teacherOnly(c);

    const group = myGroup(c, 'teacher');

    const minutes = Math.min(
        Math.max(Number(c.b.minutes) || 0, 0),
        120
    );

    group.joinOpenUntil = minutes
        ? Date.now() + minutes * 60000
        : 0;

    save();

    return {
        joinOpenUntil: group.joinOpenUntil
    };

});

// ---------------- STUDENT ROSTER ----------------

const rosterOut = group =>

    (group.roster || []).map(entry => ({

        id: entry.id,

        name: entry.name,

        pin: entry.pin,

        joined: !!entry.studentId

    }));

route('GET', '/api/groups/:id/roster', c => {

    teacherOnly(c);

    return rosterOut(myGroup(c, 'teacher'));

});

route('POST', '/api/groups/:id/roster', c => {

    teacherOnly(c);

    const group = myGroup(c, 'teacher');

    group.roster ||= [];

    const names = String(c.b.names || '')
        .split('\n')
        .map(x => x.trim())
        .filter(Boolean);

    need(
        names.length > 0 && names.length <= 300,
        400,
        'Enter student names, maximum 300'
    );

    for (const name of names) {

        let pin;

        do {

            pin = crypto.randomBytes(3)
                .toString('hex')
                .toUpperCase();

        } while (
            group.roster.some(e => e.pin === pin)
        );

        group.roster.push({

            id: uid(),

            name: name.slice(0, 60),

            pin,

            studentId: null

        });

    }

    save();

    return rosterOut(group);

});

route('POST', '/api/groups/:id/roster/remove', c => {

    teacherOnly(c);

    const group = myGroup(c, 'teacher');

    const entry = (group.roster || []).find(
        e => e.id === c.b.entryId
    );

    need(entry, 404, 'Student not found');

    group.roster = group.roster.filter(
        x => x !== entry
    );

    if (entry.studentId) {

        group.members = group.members.filter(
            id => id !== entry.studentId
        );

    }

    save();

    return { ok: true };

});

// ---------------- GROUP LIST ----------------

route('GET', '/api/groups', c => {

    return db.groups

        .filter(group =>

            c.u.role === 'teacher'
                ? group.teacherId === c.u.id
                : group.members.includes(c.u.id)

        )

        .map(group => ({

            id: group.id,

            name: group.name,

            joinCode:
                c.u.role === 'teacher'
                    ? group.joinCode
                    : undefined,

            students: group.members.length,

            joinOpenUntil:
                c.u.role === 'teacher'
                    ? (group.joinOpenUntil || 0)
                    : undefined

        }));

});

// ============================================================
// LOCATION AND BLUETOOTH HEARTBEAT
// ============================================================

route('POST', '/api/heartbeat', c => {

    studentOnly(c);

    const lat = Number(c.b.lat);

    const lng = Number(c.b.lng);

    const hasGps =

        c.b.lat !== null &&
        c.b.lat !== undefined &&
        c.b.lng !== null &&
        c.b.lng !== undefined &&

        Number.isFinite(lat) &&
        Number.isFinite(lng) &&

        lat >= -90 &&
        lat <= 90 &&

        lng >= -180 &&
        lng <= 180;

    const beaconId = String(
        c.b.bleBeaconId || ''
    ).trim().toLowerCase();

    const rssi = Number(c.b.bleRssi);

    const hasBle =

        beaconId.length > 0 &&
        Number.isInteger(rssi) &&
        rssi >= -127 &&
        rssi <= 20;

    beats.set(c.u.id, {

        lat: hasGps ? lat : null,

        lng: hasGps ? lng : null,

        hasGps,

        ip: ipOf(c.req),

        t: Date.now(),

        beaconId: hasBle ? beaconId : null,

        rssi: hasBle ? rssi : null,

        bleAt: hasBle ? Date.now() : 0

    });

    return { ok: true };

});

// ============================================================
// ATTENDANCE SESSION GENERATION
// ============================================================

function sendRound(group, {

    mode,
    lat,
    lng,
    ip,
    radius,
    minutes

}) {

    mode = [
        'gps',
        'wifi',
        'ble',
        'both'
    ].includes(mode)
        ? mode
        : 'gps';

    radius = Math.min(
        Math.max(Number(radius) || DEFAULT_RADIUS, 1),
        1000
    );

    minutes = Math.min(
        Math.max(Number(minutes) || DEFAULT_MINUTES, 1),
        15
    );

    const here = {

        lat: Number(lat),

        lng: Number(lng)

    };

    const needsGps =
        mode === 'gps' || mode === 'both';

    const needsBle =
        mode === 'ble' || mode === 'both';

    // Verify classroom GPS coordinates
    if (needsGps) {

        need(

            lat !== null &&
            lng !== null &&

            Number.isFinite(here.lat) &&
            Number.isFinite(here.lng) &&

            here.lat >= -90 &&
            here.lat <= 90 &&

            here.lng >= -180 &&
            here.lng <= 180,

            400,

            'Valid classroom GPS coordinates required'

        );

    }

    // Verify BLE configuration
    if (needsBle) {

        need(
            BLE_BEACON_ID.length > 0,
            400,
            'Classroom Bluetooth beacon is not configured'
        );

    }

    const now = Date.now();

    // Create attendance session
    const round = {

        id: uid(),

        groupId: group.id,

        date: today(),

        createdAt: now,

        expiresAt: now + minutes * 60000,

        mode,

        radius,

        classroomLocation: needsGps ? here : null,

        classroomIP: mode === 'wifi' ? ip : null,

        beaconId: needsBle ? BLE_BEACON_ID : null,

        minRssi: BLE_MIN_RSSI,

        codes: {}

    };

    const sent = [];

    const skipped = [];

    // Check every registered student
    for (const sid of group.members) {

        const student = db.users.find(
            u => u.id === sid
        );

        const b = beats.get(sid);

        let why = null;

        if (!student) {

            why = 'Student account not found';

        }

        else if (
            !b ||
            now - b.t > FRESH_MS
        ) {

            why = 'Student is offline';

        }

        else if (
            mode === 'wifi' &&
            b.ip !== ip
        ) {

            why = 'Not connected to classroom Wi-Fi';

        }

        // GPS verification
        if (!why && needsGps) {

            if (!b.hasGps) {

                why = 'GPS location unavailable';

            } else {

                const distance = meters(here, b);

                if (distance > radius) {

                    why =
                        `Outside allowed radius (${distance.toFixed(1)} metres)`;

                }

            }

        }

        // Bluetooth verification
        if (!why && needsBle) {

            if (b.beaconId !== BLE_BEACON_ID) {

                why = 'Classroom Bluetooth beacon not detected';

            }

            else if (
                b.rssi === null ||
                now - b.bleAt > BLE_FRESH_MS
            ) {

                why = 'Bluetooth signal is outdated';

            }

            else if (b.rssi < BLE_MIN_RSSI) {

                why = 'Bluetooth signal too weak';

            }

        }

        if (why) {

            skipped.push({

                name: student ? student.name : sid,

                reason: why

            });

            continue;

        }

        // Generate a personal attendance code
        round.codes[sid] = newCode();

        sent.push(student.name);

        // Send code to the individual student
        push(sid, 'code', {

            groupId: group.id,

            groupName: group.name,

            code: round.codes[sid],

            expiresAt: round.expiresAt

        });

    }

    db.rounds.push(round);

    save();

    return {

        sent,

        skipped,

        expiresAt: round.expiresAt

    };

}

// ---------------- TEACHER SEND CODE ----------------

route('POST', '/api/groups/:id/send-code', c => {

    teacherOnly(c);

    const group = myGroup(c, 'teacher');

    return sendRound(group, {

        ...c.b,

        ip: ipOf(c.req)

    });

});

// ============================================================
// AUTOMATIC ATTENDANCE SCHEDULER
// ============================================================

route('GET', '/api/groups/:id/schedule', c => {

    teacherOnly(c);

    return myGroup(c, 'teacher').schedule || null;

});

route('POST', '/api/groups/:id/schedule', c => {

    teacherOnly(c);

    const group = myGroup(c, 'teacher');

    const b = c.b;

    need(
        /^([01]\d|2[0-3]):[0-5]\d$/.test(b.time || ''),
        400,
        'Enter a time like 09:00'
    );

    need(
        Array.isArray(b.days) &&
        b.days.every(d =>
            Number.isInteger(d) &&
            d >= 0 &&
            d <= 6
        ),

        400,
        'Pick valid class days'
    );

    const mode = [
        'gps',
        'wifi',
        'ble',
        'both'
    ].includes(b.mode)
        ? b.mode
        : 'gps';

    const needsGps =
        mode === 'gps' || mode === 'both';

    if (needsGps) {

        need(

            b.lat !== null &&
            b.lng !== null &&

            Number.isFinite(Number(b.lat)) &&
            Number.isFinite(Number(b.lng)),

            400,

            'Classroom GPS location required'

        );

    }

    if (mode === 'ble' || mode === 'both') {

        need(
            BLE_BEACON_ID.length > 0,
            400,
            'Bluetooth beacon is not configured'
        );

    }

    group.schedule = {

        enabled: !!b.enabled,

        days: b.days.map(Number),

        time: b.time,

        mode,

        radius: Math.min(
            Math.max(Number(b.radius) || DEFAULT_RADIUS, 1),
            1000
        ),

        minutes: Math.min(
            Math.max(Number(b.minutes) || DEFAULT_MINUTES, 1),
            15
        ),

        lat: needsGps ? Number(b.lat) : null,

        lng: needsGps ? Number(b.lng) : null,

        ip: ipOf(c.req)

    };

    group.lastRun = null;

    save();

    return group.schedule;

});

// Automatic scheduler
setInterval(() => {

    const d = new Date();

    const hm = d.toTimeString().slice(0, 5);

    const key = today() + ' ' + hm;

    for (const group of db.groups) {

        const schedule = group.schedule;

        if (
            !schedule ||
            !schedule.enabled ||
            !schedule.days.includes(d.getDay()) ||
            schedule.time !== hm ||
            group.lastRun === key
        ) {

            continue;

        }

        group.lastRun = key;

        try {

            const result = sendRound(
                group,
                schedule
            );

            console.log(
                `[auto] ${group.name}: sent ${result.sent.length}, skipped ${result.skipped.length}`
            );

            push(
                group.teacherId,
                'attendance',
                { groupId: group.id }
            );

        } catch (error) {

            console.error(
                '[auto] failed:',
                error.message
            );

        }

    }

    save();

}, 15000);

// ============================================================
// STUDENT ATTENDANCE VERIFICATION
// ============================================================

route('POST', '/api/groups/:id/mark', c => {

    studentOnly(c);

    const group = myGroup(c, 'student');

    const code = String(
        c.b.code || ''
    ).trim();

    const now = Date.now();

    // Find the student's unexpired personal code
    const round = db.rounds

        .filter(r =>
            r.groupId === group.id &&
            r.expiresAt > now
        )

        .reverse()

        .find(r =>
            r.codes[c.u.id] === code
        );

    need(
        round,
        400,
        'Wrong or expired attendance code'
    );

    // Get latest student heartbeat
    const b = beats.get(c.u.id);

    need(
        b && now - b.t <= FRESH_MS,
        403,
        'Location or proximity report is outdated'
    );

    const needsGps =
        round.mode === 'gps' ||
        round.mode === 'both';

    const needsBle =
        round.mode === 'ble' ||
        round.mode === 'both';

    // Wi-Fi verification
    if (round.mode === 'wifi') {

        need(
            b.ip === round.classroomIP,
            403,
            'Connect to classroom Wi-Fi'
        );

    }

    // GPS verification
    if (needsGps) {

        need(
            b.hasGps && round.classroomLocation,
            403,
            'GPS location required'
        );

        const distance = meters(
            round.classroomLocation,
            b
        );

        need(
            distance <= round.radius,
            403,
            `Outside allowed ${round.radius} metre radius`
        );

    }

    // BLE verification
    if (needsBle) {

        need(

            b.beaconId === round.beaconId &&

            b.rssi !== null &&

            now - b.bleAt <= BLE_FRESH_MS &&

            b.rssi >= round.minRssi,

            403,

            'Bluetooth proximity verification failed'

        );

    }

    // Prevent duplicate attendance
    const alreadyMarked = db.attendance.find(a =>

        a.groupId === group.id &&
        a.date === round.date &&
        a.studentId === c.u.id

    );

    if (!alreadyMarked) {

        db.attendance.push({

            groupId: group.id,

            date: round.date,

            studentId: c.u.id,

            time: now,

            method: 'code'

        });

    }

    // Make code unusable after successful attendance
    delete round.codes[c.u.id];

    save();

    push(
        group.teacherId,
        'attendance',
        {
            groupId: group.id,
            name: c.u.name
        }
    );

    return {

        ok: true,

        message: 'Attendance marked successfully'

    };

});

// ============================================================
// STUDENT PENDING CODES
// ============================================================

route('GET', '/api/pending', c => {

    studentOnly(c);

    const now = Date.now();

    const out = [];

    for (const round of db.rounds) {

        if (
            round.expiresAt > now &&
            round.codes[c.u.id]
        ) {

            const group = db.groups.find(
                g => g.id === round.groupId
            );

            if (!group) continue;

            const alreadyMarked = db.attendance.find(a =>

                a.groupId === group.id &&
                a.date === round.date &&
                a.studentId === c.u.id

            );

            if (!alreadyMarked) {

                out.push({

                    groupId: group.id,

                    groupName: group.name,

                    code: round.codes[c.u.id],

                    expiresAt: round.expiresAt

                });

            }

        }

    }

    return out;

});

// ============================================================
// TEACHER DAILY ATTENDANCE REPORT
// ============================================================

route('GET', '/api/groups/:id/day', c => {

    teacherOnly(c);

    const group = myGroup(c, 'teacher');

    const date = c.q.get('date') || today();

    return {

        date,

        students: group.members.map(sid => {

            const student = db.users.find(
                u => u.id === sid
            );

            const attendance = db.attendance.find(a =>

                a.groupId === group.id &&
                a.date === date &&
                a.studentId === sid

            );

            const rosterEntry = (group.roster || []).find(
                e => e.studentId === sid
            );

            return {

                id: sid,

                name: rosterEntry
                    ? rosterEntry.name
                    : student?.name || 'Unknown student',

                present: !!attendance,

                time: attendance && attendance.time,

                method: attendance && attendance.method

            };

        })

        .sort((a, b) =>
            a.name.localeCompare(b.name)
        )

    };

});

// ============================================================
// TEACHER MANUAL ATTENDANCE OVERRIDE
// ============================================================

route('POST', '/api/groups/:id/override', c => {

    teacherOnly(c);

    const group = myGroup(c, 'teacher');

    const date = c.b.date || today();

    need(
        group.members.includes(c.b.studentId),
        400,
        'Student is not a group member'
    );

    db.attendance = db.attendance.filter(a =>

        !(
            a.groupId === group.id &&
            a.date === date &&
            a.studentId === c.b.studentId
        )

    );

    if (c.b.present) {

        db.attendance.push({

            groupId: group.id,

            date,

            studentId: c.b.studentId,

            time: Date.now(),

            method: 'teacher'

        });

    }

    save();

    return { ok: true };

});

// ============================================================
// CLEANUP EXPIRED CODES AND OLD HEARTBEATS
// ============================================================

setInterval(() => {

    const now = Date.now();

    for (const [id, beat] of beats) {

        if (now - beat.t > FRESH_MS) {

            beats.delete(id);

        }

    }

    for (const round of db.rounds) {

        if (round.expiresAt <= now) {

            round.codes = {};

        }

    }

    save();

}, 60000).unref();

// ============================================================
// HTTP SERVER
// ============================================================

const open = [
    '/api/login',
    '/api/register'
];

http.createServer((req, res) => {

    const url = new URL(
        req.url,
        'http://localhost'
    );

    const send = (status, data) => {

        res.writeHead(status, {
            'Content-Type': 'application/json'
        });

        res.end(JSON.stringify(data));

    };

    // Health check
    if (url.pathname === '/healthz') {

        res.writeHead(200);

        return res.end('ok');

    }

    // Serve frontend files
    if (!url.pathname.startsWith('/api/')) {

        const f = url.pathname === '/'
            ? 'index.html'
            : path.basename(url.pathname);

        return fs.readFile(

            path.join(__dirname, 'public', f),

            (error, data) => {

                if (error) {

                    res.writeHead(404);

                    return res.end('Not found');

                }

                res.writeHead(200, {

                    'Content-Type':
                        f.endsWith('.html')
                            ? 'text/html'
                            : 'text/plain'

                });

                res.end(data);

            }

        );

    }

    let raw = '';

    req.on('data', data => {

        raw += data;

        if (raw.length > 1024 * 1024) {
            req.destroy();
        }

    });

    req.on('end', () => {

        try {

            const b = raw
                ? JSON.parse(raw)
                : {};

            const token = (

                req.headers.authorization || ''

            ).replace(/^Bearer\s+/i, '') ||
                url.searchParams.get('token');

            const user = db.users.find(
                x => x.id === tokens.get(token)
            );

            // Server-sent events
            if (url.pathname === '/api/events') {

                need(
                    user,
                    401,
                    'Log in first'
                );

                res.writeHead(200, {

                    'Content-Type': 'text/event-stream',

                    'Cache-Control': 'no-cache',

                    Connection: 'keep-alive'

                });

                res.write(': ok\n\n');

                if (!clients.has(user.id)) {

                    clients.set(
                        user.id,
                        new Set()
                    );

                }

                clients.get(user.id).add(res);

                return req.on('close', () => {

                    const connections = clients.get(user.id);

                    if (connections) {

                        connections.delete(res);

                    }

                });

            }

            // Match routes
            for (const [method, regex, callback] of routes) {

                const match = regex.exec(url.pathname);

                if (
                    method === req.method &&
                    match
                ) {

                    if (!open.includes(url.pathname)) {

                        need(
                            user,
                            401,
                            'Log in first'
                        );

                    }

                    const result = callback({

                        req,

                        b,

                        u: user,

                        p: match.groups || {},

                        q: url.searchParams

                    });

                    return send(200, result);

                }

            }

            send(404, {
                error: 'Unknown endpoint'
            });

        } catch (error) {

            send(
                error.c || 500,
                {
                    error: error.c
                        ? error.message
                        : 'Server error'
                }
            );

            if (!error.c) {

                console.error(error);

            }

        }

    });

}).listen(PORT, () => {

    console.log(
        'Attendance system running on http://localhost:' + PORT
    );

});
