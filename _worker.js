const SUPABASE_URL = "https://zyuzorstjhsmvnbaxjld.supabase.co";
const BUCKET = "translation-documents";
const MAX_FILE_SIZE = 10 * 1024 * 1024;
const ALLOWED_TYPES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
  "text/plain"
]);
const ALLOWED_DIRECTIONS = new Set([
  "Kafi Noonoo → Amharic",
  "Kafi Noonoo → English",
  "Amharic → Kafi Noonoo",
  "English → Kafi Noonoo"
]);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

function isSameOrigin(request) {
  const origin = request.headers.get("Origin");
  return !origin || origin === new URL(request.url).origin;
}

function supabaseHeaders(secret, extra = {}) {
  return {
    "apikey": secret,
    "Authorization": `Bearer ${secret}`,
    ...extra
  };
}

async function submitRequest(request, env) {
  if (!isSameOrigin(request)) return json({ error: "Forbidden origin." }, 403);
  if (!env.SUPABASE_SECRET_KEY) {
    return json({ error: "The service is not fully configured." }, 503);
  }

  const form = await request.formData();
  const name = String(form.get("customer_name") || "").trim();
  const contact = String(form.get("customer_contact") || "").trim();
  const direction = String(form.get("language_direction") || "");
  const sourceText = String(form.get("source_text") || "").trim();
  const file = form.get("source_file");

  if (!name || !contact || !ALLOWED_DIRECTIONS.has(direction) || (!sourceText && !(file instanceof File))) {
    return json({ error: "Please complete all required fields and provide text or a document." }, 400);
  }
  if (name.length > 200 || contact.length > 200 || sourceText.length > 10000) {
    return json({ error: "One or more fields exceed the allowed length." }, 400);
  }

  let filePath = null;
  if (file instanceof File && file.size > 0) {
    if (file.size > MAX_FILE_SIZE || !ALLOWED_TYPES.has(file.type)) {
      return json({ error: "The document type or size is not allowed." }, 400);
    }
    const extensions = {
      "application/pdf": "pdf",
      "image/jpeg": "jpg",
      "image/png": "png",
      "image/webp": "webp",
      "text/plain": "txt"
    };
    filePath = `${crypto.randomUUID()}.${extensions[file.type]}`;

    const uploadResponse = await fetch(
      `${SUPABASE_URL}/storage/v1/object/${BUCKET}/${filePath}`,
      {
        method: "POST",
        headers: supabaseHeaders(env.SUPABASE_SECRET_KEY, {
          "Content-Type": file.type,
          "x-upsert": "false"
        }),
        body: file
      }
    );
    if (!uploadResponse.ok) {
      console.error("Document upload failed with status", uploadResponse.status);
      return json({ error: "The document could not be uploaded. Please try again." }, 502);
    }
  }

  const rpcResponse = await fetch(
    `${SUPABASE_URL}/rest/v1/rpc/submit_translation_request`,
    {
      method: "POST",
      headers: supabaseHeaders(env.SUPABASE_SECRET_KEY, {
        "Content-Type": "application/json"
      }),
      body: JSON.stringify({
        p_customer_name: name,
        p_customer_contact: contact,
        p_language_direction: direction,
        p_source_text: sourceText,
        p_source_file_path: filePath
      })
    }
  );

  if (!rpcResponse.ok) {
    console.error("Request submission failed with status", rpcResponse.status);
    return json({ error: "Your request could not be submitted. Please try again." }, 502);
  }

  const result = await rpcResponse.json();
  if (!Array.isArray(result) || !result[0]) {
    return json({ error: "The service returned an unexpected response." }, 502);
  }
  return json(result[0]);
}

async function trackRequest(request, env) {
  if (!isSameOrigin(request)) return json({ error: "Forbidden origin." }, 403);
  if (!env.SUPABASE_SECRET_KEY) {
    return json({ error: "The service is not fully configured." }, 503);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid request." }, 400);
  }

  const reference = String(body.reference_number || "").trim();
  const trackingCode = String(body.tracking_code || "").trim();
  if (!reference || !trackingCode || reference.length > 100 || trackingCode.length > 100) {
    return json({ error: "Enter a valid reference number and tracking code." }, 400);
  }

  const response = await fetch(
    `${SUPABASE_URL}/rest/v1/rpc/track_translation_request`,
    {
      method: "POST",
      headers: supabaseHeaders(env.SUPABASE_SECRET_KEY, {
        "Content-Type": "application/json"
      }),
      body: JSON.stringify({
        p_reference_number: reference,
        p_tracking_code: trackingCode
      })
    }
  );

  if (!response.ok) {
    console.error("Request tracking failed with status", response.status);
    return json({ error: "Unable to check the request right now." }, 502);
  }
  return json(await response.json());
}


async function cleanupExpiredContent(env) {
  if (!env.SUPABASE_SECRET_KEY) {
    throw new Error("Retention cleanup is missing its Supabase service credential.");
  }

  const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
  const query = new URLSearchParams({
    select: "id,source_file_path",
    status: "eq.Completed",
    delivered_at: "lt." + cutoff,
    content_deleted_at: "is.null",
    limit: "100"
  });

  const candidatesResponse = await fetch(
    `${SUPABASE_URL}/rest/v1/translation_requests?${query.toString()}`,
    { headers: supabaseHeaders(env.SUPABASE_SECRET_KEY) }
  );

  if (!candidatesResponse.ok) {
    console.error("Retention candidate lookup failed with status", candidatesResponse.status);
    throw new Error("Could not inspect expired translation content.");
  }

  const candidates = await candidatesResponse.json();
  if (!Array.isArray(candidates) || candidates.length === 0) {
    console.log("Retention cleanup: no expired records found.");
    return;
  }

  if (env.RETENTION_DELETE_ENABLED !== "true") {
    console.log("Retention cleanup DRY RUN: eligible records found:", candidates.length);
    return;
  }

  for (const candidate of candidates) {
    try {
      if (candidate.source_file_path) {
        const storageResponse = await fetch(
          `${SUPABASE_URL}/storage/v1/object/${BUCKET}`,
          {
            method: "DELETE",
            headers: supabaseHeaders(env.SUPABASE_SECRET_KEY, {
              "Content-Type": "application/json"
            }),
            body: JSON.stringify({
              prefixes: [String(candidate.source_file_path)]
            })
          }
        );

        if (!storageResponse.ok) {
          console.error(
            "Retention storage deletion failed for request",
            candidate.id,
            "with status",
            storageResponse.status
          );
          continue;
        }
      }

      const updateFilters = {
        id: "eq." + candidate.id,
        status: "eq.Completed",
        delivered_at: "lt." + cutoff,
        content_deleted_at: "is.null"
      };
      updateFilters.source_file_path = candidate.source_file_path === null
        ? "is.null"
        : "eq." + candidate.source_file_path;
      const updateQuery = new URLSearchParams(updateFilters);

      const updateResponse = await fetch(
        `${SUPABASE_URL}/rest/v1/translation_requests?${updateQuery.toString()}`,
        {
          method: "PATCH",
          headers: supabaseHeaders(env.SUPABASE_SECRET_KEY, {
            "Content-Type": "application/json",
            "Prefer": "return=representation"
          }),
          body: JSON.stringify({
            source_text: null,
            translated_text: null,
            source_file_path: null,
            content_deleted_at: new Date().toISOString()
          })
        }
      );

      if (!updateResponse.ok) {
        console.error(
          "Retention database cleanup failed for request",
          candidate.id,
          "with status",
          updateResponse.status
        );
        continue;
      }

      const updatedRows = await updateResponse.json();
      if (Array.isArray(updatedRows) && updatedRows.length === 1) {
        console.log("Retention cleanup completed for request", candidate.id);
      } else {
        console.log("Retention cleanup skipped after eligibility changed for request", candidate.id);
      }
    } catch (error) {
      console.error(
        "Retention cleanup failed for request",
        candidate.id,
        error?.message || "unknown error"
      );
    }
  }
}

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(cleanupExpiredContent(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/submit") {
      if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
      try {
        return await submitRequest(request, env);
      } catch (error) {
        console.error("Submission handler error:", error?.message || "unknown");
        return json({ error: "An unexpected error occurred. Please try again." }, 500);
      }
    }
    if (url.pathname === "/api/track") {
      if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
      try {
        return await trackRequest(request, env);
      } catch (error) {
        console.error("Tracking handler error:", error?.message || "unknown");
        return json({ error: "An unexpected error occurred. Please try again." }, 500);
      }
    }
    return env.ASSETS.fetch(request);
  }
};
