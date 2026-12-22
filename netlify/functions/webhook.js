const crypto = require("crypto");
const https = require("https");
const Stripe = require("stripe");
const { createClient } = require("@supabase/supabase-js");

const ACCESS_BASE =
  "https://dulcet-sorbet-41b108.netlify.app/access";

const TOURS = {
  Ross: "Ross Island Uncovered: Castles, Copper & Conflict",
  Muckross: "Muckross Park Revealed: History, Folklore & Wildlife",
  National: "Discover Killarney National Park",
  Hags: "Hag's Glen: Path to the Devil's Ladder"
};

function respond(statusCode, body) {
  return {
    statusCode,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  };
}

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function resendRequest(payload, idempotencyKey) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);

    const req = https.request(
      {
        hostname: "api.resend.com",
        path: "/emails",
        method: "POST",
        headers: {
          Authorization: `Bearer ${requiredEnv("RESEND_API_KEY")}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
          "Idempotency-Key": idempotencyKey
        }
      },
      (res) => {
        let body = "";

        res.on("data", chunk => {
          body += chunk;
        });

        res.on("end", () => {
          const status = res.statusCode || 500;

          if (status >= 200 && status < 300) {
            resolve(body);
          } else {
            reject(new Error(`Resend failed: ${status}`));
          }
        });
      }
    );

    req.setTimeout(8000, () => {
      req.destroy(new Error("Resend request timed out"));
    });

    req.on("error", reject);
    req.write(data);
    req.end();
  });
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function sendAccessEmail(email, tours, sessionId) {
  const subject = tours.length === 1
    ? `Your Tour Access Link – ${tours[0].product}`
    : "Your Killarney Audio Tours Access Links";

  const links = tours.map(tour => ({
    name: tour.product,
    url: `${ACCESS_BASE}?token=${encodeURIComponent(tour.token)}`
  }));

  const text = [
    "Thanks for your purchase!",
    "",
    ...links.flatMap(link => [
      link.name,
      link.url,
      ""
    ]),
    "Each access link can be opened up to 4 times.",
    "If you need assistance, simply reply to this email.",
    "",
    "Enjoy your experience!",
    "Killarney Audio Tours"
  ].join("\n");

  const html = `
    <div style="font-family:system-ui,Arial,sans-serif;
                font-size:16px;line-height:1.6;">
      <h2>Your Tour Access</h2>
      <p>Thanks for your purchase!</p>

      ${links.map(link => `
        <p><strong>${escapeHtml(link.name)}</strong></p>
        <p>
          <a href="${escapeHtml(link.url)}"
             style="display:inline-block;padding:12px 18px;
                    border-radius:10px;background:#111;
                    color:#fff;text-decoration:none;">
            Open your tour
          </a>
        </p>
        <p style="word-break:break-word;">
          <a href="${escapeHtml(link.url)}">
            ${escapeHtml(link.url)}
          </a>
        </p>
      `).join("")}

      <p>Each access link can be opened up to
         <strong>4 times</strong>.</p>

      <p>If you have any trouble accessing your tour,
         simply reply to this email.</p>

      <p>Enjoy your experience,<br>
         Killarney Audio Tours</p>
    </div>
  `;

  await resendRequest({
    from: requiredEnv("RESEND_FROM_EMAIL"),
    to: [email],
    reply_to: process.env.SUPPORT_REPLY_TO ||
      "info@killarneyaudiotours.com",
    subject,
    text,
    html
  }, `tour-access/${sessionId}`);
}

async function findToken(supabase, orderId) {
  const { data, error } = await supabase
    .from("tokens")
    .select("order_id,token,product,tour_folder,stripe_email_sent_at")
    .eq("order_id", orderId)
    .maybeSingle();

  if (error) throw new Error(error.message);

  return data;
}

async function getOrCreateToken(supabase, sessionId, folder) {
  const orderId = `stripe:${sessionId}:${folder}`;
  const existing = await findToken(supabase, orderId);

  if (existing) return existing;

  const { data, error } = await supabase
    .from("tokens")
    .insert({
      order_id: orderId,
      token: crypto.randomBytes(16).toString("hex"),
      product: TOURS[folder],
      tour_folder: folder,
      created_at: new Date().toISOString(),
      expires_at: "2099-01-01T00:00:00.000Z",
      uses: 0,
      max_uses: 4
    })
    .select("order_id,token,product,tour_folder,stripe_email_sent_at")
    .single();

  if (error) {
    // Another delivery may already have created this token.
    if (error.code === "23505") {
      const existing = await findToken(supabase, orderId);
      if (existing) return existing;
    }

    throw new Error(error.message);
  }

  return data;
}

exports.handler = async function (event) {
  if (event.httpMethod !== "POST") {
    return respond(405, { error: "Method not allowed" });
  }

  try {
    const stripe = new Stripe(
      requiredEnv("STRIPE_SECRET_KEY")
    );

    const signature = Object.entries(event.headers || {})
      .find(([key]) => key.toLowerCase() === "stripe-signature")
      ?.[1];

    const rawBody = event.isBase64Encoded
      ? Buffer.from(event.body || "", "base64")
      : event.body || "";

    let stripeEvent;

    try {
      stripeEvent = stripe.webhooks.constructEvent(
        rawBody,
        signature,
        requiredEnv("STRIPE_WEBHOOK_SECRET")
      );
    } catch (error) {
      return respond(400, {
        error: "Invalid webhook signature"
      });
    }

    const supportedEvents = [
      "checkout.session.completed",
      "checkout.session.async_payment_succeeded"
    ];

    if (!supportedEvents.includes(stripeEvent.type)) {
      return respond(200, { received: true });
    }

    const mode = requiredEnv("STRIPE_MODE");

    if (!["test", "live"].includes(mode)) {
      throw new Error("Invalid STRIPE_MODE");
    }

    const isLive = mode === "live";

    if (stripeEvent.livemode !== isLive) {
      return respond(400, {
        error: "Incorrect payment environment"
      });
    }

    const session = await stripe.checkout.sessions.retrieve(
      stripeEvent.data.object.id,
      { expand: ["line_items"] }
    );

    if (session.livemode !== isLive) {
      return respond(400, {
        error: "Incorrect session environment"
      });
    }

    if (
      session.mode !== "payment" ||
      session.status !== "complete" ||
      session.payment_status !== "paid"
    ) {
      return respond(200, {
        received: true,
        fulfilled: false
      });
    }

    const email = session.customer_details?.email ||
      session.customer_email;

    if (!email) {
      throw new Error("Missing customer email");
    }

    // Only the authorised tester can receive sandbox access.
    if (!isLive) {
      const testEmail = requiredEnv("STRIPE_TEST_EMAIL");

      if (email.toLowerCase() !== testEmail.toLowerCase()) {
        return respond(200, {
          received: true,
          fulfilled: false,
          reason: "Unauthorised test recipient"
        });
      }
    }

    // Map approved Stripe price IDs to existing tour folders.
    const priceMap = JSON.parse(
      requiredEnv("STRIPE_PRICE_MAP")
    );

    const items = session.line_items?.data || [];

    if (!items.length || session.line_items?.has_more) {
      throw new Error("Unable to read complete order items");
    }

    const folders = new Set();

    for (const item of items) {
      const priceId = item.price?.id;
      const mappedTours = priceMap[priceId];

      if (
        item.quantity !== 1 ||
        !Array.isArray(mappedTours) ||
        mappedTours.length === 0
      ) {
        throw new Error("Unrecognised product or quantity");
      }

      for (const folder of mappedTours) {
        if (!Object.hasOwn(TOURS, folder)) {
          throw new Error("Invalid tour folder");
        }

        folders.add(folder);
      }
    }

    const supabase = createClient(
      requiredEnv("SUPABASE_URL"),
      requiredEnv("SUPABASE_SERVICE_ROLE_KEY")
    );

    const tours = [];

    for (const folder of folders) {
      tours.push(
        await getOrCreateToken(supabase, session.id, folder)
      );
    }

    if (!tours.every(tour => tour.stripe_email_sent_at)) {
      await sendAccessEmail(email, tours, session.id);

      const { error } = await supabase
        .from("tokens")
        .update({
          stripe_email_sent_at: new Date().toISOString()
        })
        .in("order_id", tours.map(tour => tour.order_id));

      if (error) throw new Error(error.message);
    }

    return respond(200, {
      success: true,
      toursFulfilled: tours.length
    });

  } catch (error) {
    console.error("Stripe fulfilment error:", error.message);

    return respond(500, {
      error: "Unable to fulfil order"
    });
  }
};