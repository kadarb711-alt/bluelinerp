const DEFAULTS = {
    discord: "https://discord.gg/DyxGJ6CnD",
    server: "lemr9vv",

    description:
        "Welcome to BlueLineRP, a public FiveM roleplay community. " +
        "Create your character, build your reputation and discover " +
        "where your story takes you.",

    maintenance: false,
    snow: true,

    rules: [
        "Respect All Players|Harassment and discrimination are prohibited.",
        "No Random Deathmatch|Do not attack players without valid roleplay justification.",
        "No Vehicle Deathmatch|Do not randomly use vehicles to harm players.",
        "No Metagaming|Keep out-of-character information separate from roleplay.",
        "Value Your Life|React realistically to dangerous situations.",
        "No Cheating|Cheating and intentional exploitation are prohibited.",
        "Stay In Character|Remain in character during active roleplay scenarios."
    ].join("\n")
};

function reply(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "DENY"
        }
    });
}

function text(value) {
    return typeof value === "string" ? value.trim() : "";
}

function validId(value) {
    return Number.isSafeInteger(value) && value > 0;
}

async function digest(value) {
    const bytes = new TextEncoder().encode(value);

    const hash = await crypto.subtle.digest(
        "SHA-256",
        bytes
    );

    return new Uint8Array(hash);
}

async function sameSecret(first, second) {
    const a = await digest(first);
    const b = await digest(second);

    if (typeof crypto.subtle.timingSafeEqual === "function") {
        return crypto.subtle.timingSafeEqual(a,b);
    }

    let difference = 0;

    for (let i = 0; i < a.length; i++) {
        difference |= a[i] ^ b[i];
    }

    return difference === 0;
}

let initialization;

async function initialize(db) {
    if (!initialization) {
        initialization = db.batch([

            db.prepare(`
                CREATE TABLE IF NOT EXISTS settings (
                    id INTEGER PRIMARY KEY,
                    content TEXT NOT NULL
                )
            `),

            db.prepare(`
                CREATE TABLE IF NOT EXISTS news (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    title TEXT NOT NULL,
                    content TEXT NOT NULL,
                    created_at TEXT DEFAULT CURRENT_TIMESTAMP
                )
            `),

            db.prepare(`
                CREATE TABLE IF NOT EXISTS submissions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    kind TEXT NOT NULL,
                    name TEXT NOT NULL,
                    discord TEXT NOT NULL,
                    message TEXT NOT NULL,
                    status TEXT DEFAULT 'pending',
                    created_at TEXT DEFAULT CURRENT_TIMESTAMP
                )
            `),

            db.prepare(`
                CREATE TABLE IF NOT EXISTS rate_limits (
                    key TEXT PRIMARY KEY,
                    count INTEGER NOT NULL,
                    expires INTEGER NOT NULL
                )
            `),

            db.prepare(`
                INSERT OR IGNORE INTO settings (id, content)
                VALUES (1, ?)
            `).bind(JSON.stringify(DEFAULTS))

        ]).catch(error => {
            initialization = undefined;
            throw error;
        });
    }

    await initialization;
}

async function getSettings(db) {
    const row = await db.prepare(
        "SELECT content FROM settings WHERE id = 1"
    ).first();

    return {
        ...DEFAULTS,
        ...JSON.parse(row.content)
    };
}

async function getNews(db, limit = 10) {
    const result = await db.prepare(`
        SELECT id, title, content, created_at
        FROM news
        ORDER BY id DESC
        LIMIT ?
    `).bind(limit).all();

    return result.results;
}

async function rateLimit(db, ip, type, limit, seconds) {
    const now = Math.floor(Date.now() / 1000);
    const bucket = Math.floor(now / seconds);

    const bytes = await digest(
        ip + ":" + type + ":" + bucket
    );

    const key = Array.from(bytes)
        .map(byte => byte.toString(16).padStart(2,"0"))
        .join("");

    const row = await db.prepare(`
        INSERT INTO rate_limits (key, count, expires)
        VALUES (?, 1, ?)
        ON CONFLICT(key)
        DO UPDATE SET count = count + 1
        RETURNING count
    `).bind(
        key,
        (bucket + 1) * seconds
    ).first();

    if (Math.random() < .03) {
        await db.prepare(`
            DELETE FROM rate_limits WHERE expires < ?
        `).bind(now).run();
    }

    return row.count <= limit;
}

export async function onRequestPost(context) {
    const { request, env } = context;

    if (!env.DB) {
        return reply({
            error: "Database binding DB has not been configured."
        }, 503);
    }

    const origin = request.headers.get("Origin");

    if (origin && origin !== new URL(request.url).origin) {
        return reply({error: "Invalid request origin."},403);
    }

    const contentType = request.headers.get("Content-Type") || "";

    if (!contentType.includes("application/json")) {
        return reply({error:"JSON required."},415);
    }

    if (Number(request.headers.get("Content-Length")) > 100000) {
        return reply({error:"Request too large."},413);
    }

    let body;

    try {
        const raw = await request.text();

        if (raw.length > 100000) {
            return reply({error:"Request too large."},413);
        }

        body = JSON.parse(raw);

        if (!body || typeof body !== "object" || Array.isArray(body)) {
            throw new Error("Invalid JSON");
        }
    } catch {
        return reply({error:"Invalid request."},400);
    }

    const db = env.DB;
    const action = body.action;

    const ip = request.headers.get("CF-Connecting-IP")
        || "unknown";

    try {
        await initialize(db);

        // PUBLIC WEBSITE DATA

        if (action === "public") {
            const [settings,news] = await Promise.all([
                getSettings(db),
                getNews(db,10)
            ]);

            return reply({settings,news});
        }

        // PUBLIC APPLICATION AND APPEAL SUBMISSIONS

        if (action === "submit") {

            const kind = text(body.kind);
            const name = text(body.name);
            const discord = text(body.discord);
            const message = text(body.message);

            if (!["application","appeal"].includes(kind)) {
                return reply({error:"Invalid form."},400);
            }

            if (
                name.length < 1 ||
                name.length > 80 ||
                discord.length < 1 ||
                discord.length > 80 ||
                message.length < 20 ||
                message.length > 4000
            ) {
                return reply({
                    error:
                        "Please complete all fields. " +
                        "Your message must be 20–4000 characters."
                },400);
            }

            const allowed = await rateLimit(
                db,ip,"submit",5,3600
            );

            if (!allowed) {
                return reply({
                    error:
                        "Too many submissions. Please try again later."
                },429);
            }

            await db.prepare(`
                INSERT INTO submissions (
                    kind,name,discord,message
                )
                VALUES (?,?,?,?)
            `).bind(
                kind,name,discord,message
            ).run();

            return reply({success:true});
        }

        // OWNER AUTHENTICATION

        if (
            !env.ADMIN_PASSWORD ||
            env.ADMIN_PASSWORD.length < 16
        ) {
            return reply({
                error:
                    "Administrator password has not been configured."
            },503);
        }

        const authorization =
            request.headers.get("Authorization") || "";

        const password = authorization.startsWith("Bearer ")
            ? authorization.slice(7)
            : "";

        const validPassword = await sameSecret(
            password,
            env.ADMIN_PASSWORD
        );

        if (!validPassword) {
            const allowed = await rateLimit(
                db,ip,"admin",5,900
            );

            if (!allowed) {
                return reply({
                    error:
                        "Too many failed attempts. Try again later."
                },429);
            }

            return reply({
                error:"Incorrect administrator password."
            },401);
        }

        // ADMIN DASHBOARD

        if (action === "dashboard") {
            const [settings,news,submissions] =
                await Promise.all([

                    getSettings(db),

                    getNews(db,200),

                    db.prepare(`
                        SELECT
                            id,kind,name,discord,message,
                            status,created_at
                        FROM submissions
                        ORDER BY id DESC
                        LIMIT 500
                    `).all()

                ]);

            return reply({
                settings,
                news,
                submissions: submissions.results
            });
        }

        // PUBLISH ANNOUNCEMENT

        if (action === "publish") {
            const title = text(body.title);
            const content = text(body.content);

            if (
                !title ||
                !content ||
                title.length > 150 ||
                content.length > 5000
            ) {
                return reply({
                    error:"Invalid announcement."
                },400);
            }

            await db.prepare(`
                INSERT INTO news (title,content)
                VALUES (?,?)
            `).bind(title,content).run();

            return reply({success:true});
        }

        // DELETE ANNOUNCEMENT

        if (action === "deleteNews") {
            if (!validId(body.id)) {
                return reply({error:"Invalid announcement ID."},400);
            }

            await db.prepare(`
                DELETE FROM news WHERE id = ?
            `).bind(body.id).run();

            return reply({success:true});
        }

        // REVIEW APPLICATION OR APPEAL

        if (action === "review") {
            if (
                !validId(body.id) ||
                !["approved","denied","pending"].includes(body.status)
            ) {
                return reply({error:"Invalid review."},400);
            }

            await db.prepare(`
                UPDATE submissions
                SET status = ?
                WHERE id = ?
            `).bind(body.status,body.id).run();

            return reply({success:true});
        }

        // DELETE APPLICATION OR APPEAL

        if (action === "deleteSubmission") {
            if (!validId(body.id)) {
                return reply({error:"Invalid submission ID."},400);
            }

            await db.prepare(`
                DELETE FROM submissions WHERE id = ?
            `).bind(body.id).run();

            return reply({success:true});
        }

        // SAVE WEBSITE SETTINGS

        if (action === "settings") {
            const discord = text(body.discord);
            const server = text(body.server);
            const description = text(body.description);
            const rules = text(body.rules);

            const discordPattern =
                /^https:\/\/(?:discord\.gg\/|discord\.com\/invite\/)[A-Za-z0-9_-]+$/;

            const serverPattern =
                /^[A-Za-z0-9_-]{3,32}$/;

            if (!discordPattern.test(discord)) {
                return reply({
                    error:"Enter a valid Discord invitation."
                },400);
            }

            if (!serverPattern.test(server)) {
                return reply({
                    error:"Enter only your FiveM join code."
                },400);
            }

            if (
                !description ||
                description.length > 1500 ||
                !rules ||
                rules.length > 20000
            ) {
                return reply({
                    error:"Invalid description or rules."
                },400);
            }

            const settings = {
                discord,
                server,
                description,
                rules,
                maintenance: body.maintenance === true,
                snow: body.snow === true
            };

            await db.prepare(`
                UPDATE settings
                SET content = ?
                WHERE id = 1
            `).bind(JSON.stringify(settings)).run();

            return reply({success:true});
        }

        return reply({error:"Unknown action."},400);

    } catch (error) {
        console.error("BlueLineRP API error:",error.message);

        return reply({
            error:"A database error occurred. Please try again."
        },500);
    }
}