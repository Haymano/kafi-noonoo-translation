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

function isSafeRetentionObjectPath(path) {
  return typeof path === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(pdf|jpg|png|webp|txt)$/i.test(path);
}

async function recordRetentionQueueFailure(env, itemId, message) {
  try {
    const response = await fetch(
      `${SUPABASE_URL}/rest/v1/translation_storage_deletion_queue?id=eq.${itemId}&deleted_at=is.null`,
      {
        method: "PATCH",
        headers: supabaseHeaders(env.SUPABASE_SECRET_KEY, {
          "Content-Type": "application/json"
        }),
        body: JSON.stringify({
          last_error: message,
          last_attempt_at: new Date().toISOString()
        })
      }
    );
    if (!response.ok) {
      console.error("Could not record retention retry for queue item", itemId, "with status", response.status);
    }
  } catch (error) {
    console.error("Could not record retention retry for queue item", itemId, error?.message || "unknown error");
  }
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




async function getPaymentInfo(request, env) {
  if (!isSameOrigin(request)) return json({error:"Forbidden origin."},403);
  if (!env.SUPABASE_SECRET_KEY) return json({error:"Service unavailable."},503);
  let body; try { body=await request.json(); } catch { return json({error:"Invalid request."},400); }
  const reference=String(body.reference_number||"").trim();
  const trackingCode=String(body.tracking_code||"").trim();
  if (!reference||!trackingCode||reference.length>100||trackingCode.length>100) return json({error:"Enter valid tracking details."},400);
  const response=await fetch(`${SUPABASE_URL}/rest/v1/rpc/customer_payment_info`,{
    method:"POST",headers:supabaseHeaders(env.SUPABASE_SECRET_KEY,{"Content-Type":"application/json"}),
    body:JSON.stringify({p_reference_number:reference,p_tracking_code:trackingCode})
  });
  if(!response.ok){console.error("Payment information lookup failed",response.status);return json({error:"Unable to load payment information."},502);}
  const rows=await response.json(); if(!Array.isArray(rows)||!rows[0]) return json({error:"Request not found."},404);
  const row=rows[0];
  return json({...row,payment_instructions:row.quoted_amount==null?null:{
    Telebirr:{phone:"+251900257449"},
    "CBE Birr":{phone:"+251900257449"},
    "Bank transfer":{bank:"Commercial Bank of Ethiopia",account_number:"1000097052461",account_holder:"Haymanot Kemeto Keto"}
  }});
}

async function submitPaymentReceipt(request,env){
  if(!isSameOrigin(request)) return json({error:"Forbidden origin."},403);
  if(!env.SUPABASE_SECRET_KEY) return json({error:"Service unavailable."},503);
  let form;try{form=await request.formData();}catch{return json({error:"Invalid submission."},400);}
  const reference=String(form.get("reference_number")||"").trim();
  const trackingCode=String(form.get("tracking_code")||"").trim();
  const method=String(form.get("payment_method")||"");
  const amount=Number(form.get("amount"));
  const transactionReference=String(form.get("transaction_reference")||"").trim().slice(0,160);
  const file=form.get("receipt");
  if(!reference||!trackingCode||reference.length>100||trackingCode.length>100) return json({error:"Enter valid tracking details."},400);
  if(!["Telebirr","CBE Birr","Bank transfer"].includes(method)) return json({error:"Select a supported payment method."},400);
  if(!Number.isFinite(amount)||amount<=0||amount>100000000) return json({error:"Enter a valid amount."},400);
  if(!(file instanceof File)||file.size<1||file.size>10*1024*1024) return json({error:"Attach a receipt up to 10 MB."},400);
  const types={"application/pdf":"pdf","image/jpeg":"jpg","image/png":"png","image/webp":"webp"};
  if(!types[file.type]) return json({error:"Receipt must be PDF, JPG, PNG or WEBP."},400);
  const infoResponse=await fetch(`${SUPABASE_URL}/rest/v1/rpc/customer_payment_info`,{
    method:"POST",headers:supabaseHeaders(env.SUPABASE_SECRET_KEY,{"Content-Type":"application/json"}),
    body:JSON.stringify({p_reference_number:reference,p_tracking_code:trackingCode})
  });
  if(!infoResponse.ok)return json({error:"Unable to verify request."},502);
  const rows=await infoResponse.json();if(!Array.isArray(rows)||!rows[0])return json({error:"Request not found."},404);
  const order=rows[0];if(order.quoted_amount==null||Number(order.quoted_amount)<=0)return json({error:"The administrator has not confirmed your quotation yet."},409);
  const balance=Number(order.quoted_amount)-Number(order.net_paid||0);
  if(balance<=0)return json({error:"This request has no outstanding balance."},409);
  if(amount>balance+0.0001)return json({error:"The amount exceeds the outstanding balance."},400);
  const path=`${crypto.randomUUID()}.${types[file.type]}`;
  const bytes=await file.arrayBuffer();
  const upload=await fetch(`${SUPABASE_URL}/storage/v1/object/payment-receipts/${path}`,{
    method:"POST",headers:supabaseHeaders(env.SUPABASE_SECRET_KEY,{"Content-Type":file.type,"x-upsert":"false"}),body:bytes
  });
  if(!upload.ok){console.error("Receipt storage upload failed",upload.status);return json({error:"Receipt upload failed. Please try again."},502);}
  const insert=await fetch(`${SUPABASE_URL}/rest/v1/translation_receipts`,{
    method:"POST",headers:supabaseHeaders(env.SUPABASE_SECRET_KEY,{"Content-Type":"application/json","Prefer":"return=minimal"}),
    body:JSON.stringify({request_id:order.request_id,receipt_path:path,payment_method:method,claimed_amount:amount,customer_transaction_reference:transactionReference||null})
  });
  if(!insert.ok){
    await fetch(`${SUPABASE_URL}/storage/v1/object/payment-receipts`,{method:"DELETE",headers:supabaseHeaders(env.SUPABASE_SECRET_KEY,{"Content-Type":"application/json"}),body:JSON.stringify({prefixes:[path]})});
    if(insert.status===409)return json({error:"A receipt is already awaiting review. Please wait for the administrator's decision."},409);
    console.error("Receipt record insert failed",insert.status);return json({error:"Receipt could not be registered. Please try again."},502);
  }
  return json({success:true,message:"Receipt submitted for administrator verification. Your payment is not yet approved."});
}

\nconst RETENTION_TEST_QUEUE_ID = 1;
const RETENTION_TEST_REQUEST_ID = 10;
const RETENTION_TEST_OBJECT_PATH = "a60b321f-2736-4f0d-b225-3f3da6547f95.txt";

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

async function testOnlyDeleteKnownDummyQueueItem(request, env) {
  if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
  if (!isSameOrigin(request)) return json({ error: "Forbidden origin." }, 403);
  if (env.RETENTION_TEST_MODE !== "true" || !env.RETENTION_TEST_TOKEN) {
    return json({ error: "Not found." }, 404);
  }
  const suppliedToken = request.headers.get("Authorization") || "";
  if (!constantTimeEqual(suppliedToken, `Bearer ${env.RETENTION_TEST_TOKEN}`)) {
    return json({ error: "Unauthorized." }, 401);
  }
  if (!env.SUPABASE_SECRET_KEY) {
    return json({ error: "The service is not fully configured." }, 503);
  }

  const query = new URLSearchParams({
    select: "id,request_id,object_path",
    id: "eq." + RETENTION_TEST_QUEUE_ID,
    request_id: "eq." + RETENTION_TEST_REQUEST_ID,
    deleted_at: "is.null",
    limit: "1"
  });
  const lookup = await fetch(
    `${SUPABASE_URL}/rest/v1/translation_storage_deletion_queue?${query.toString()}`,
    { headers: supabaseHeaders(env.SUPABASE_SECRET_KEY) }
  );
  if (!lookup.ok) {
    console.error("Retention test queue lookup failed with status", lookup.status);
    return json({ error: "Could not verify the designated test queue item." }, 502);
  }
  const rows = await lookup.json();
  if (!Array.isArray(rows) || rows.length !== 1 ||
      rows[0].id !== RETENTION_TEST_QUEUE_ID ||
      rows[0].request_id !== RETENTION_TEST_REQUEST_ID ||
      rows[0].object_path !== RETENTION_TEST_OBJECT_PATH) {
    return json({ error: "The designated dummy queue item was not found exactly as expected; no deletion was attempted." }, 409);
  }

  const item = rows[0];
  try {
    if (!isSafeRetentionObjectPath(item.object_path)) {
      return json({ error: "The designated object path failed validation." }, 409);
    }
    const listUrl = `${SUPABASE_URL}/storage/v1/object/list/${BUCKET}`;
    const listHeaders = supabaseHeaders(env.SUPABASE_SECRET_KEY, {
      "Content-Type": "application/json"
    });
    const listBody = JSON.stringify({ prefix: item.object_path, limit: 100, offset: 0 });
    const before = await fetch(listUrl, { method: "POST", headers: listHeaders, body: listBody });
    if (!before.ok) {
      return json({ error: "Could not verify the dummy file in Storage; no deletion was attempted." }, 502);
    }
    const beforeRows = await before.json();
    const existsBefore = Array.isArray(beforeRows) &&
      beforeRows.some(object => object.name === RETENTION_TEST_OBJECT_PATH);

    if (existsBefore) {
      const deletion = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}`, {
        method: "DELETE",
        headers: supabaseHeaders(env.SUPABASE_SECRET_KEY, {
          "Content-Type": "application/json"
        }),
        body: JSON.stringify({ prefixes: [RETENTION_TEST_OBJECT_PATH] })
      });
      if (!deletion.ok) {
        await recordRetentionQueueFailure(env, item.id, "Dummy test Storage deletion failed; will retry.");
        return json({ error: "Storage rejected deletion; the queue item remains pending." }, 502);
      }
    }

    const verify = await fetch(listUrl, { method: "POST", headers: listHeaders, body: listBody });
    if (!verify.ok) {
      await recordRetentionQueueFailure(env, item.id, "Could not verify dummy object absence after deletion.");
      return json({ error: "Deletion was requested, but absence could not be verified. Queue remains pending." }, 502);
    }
    const afterRows = await verify.json();
    const stillExists = Array.isArray(afterRows) &&
      afterRows.some(object => object.name === RETENTION_TEST_OBJECT_PATH);
    if (stillExists) {
      await recordRetentionQueueFailure(env, item.id, "Dummy object still exists after deletion attempt.");
      return json({ error: "The dummy file is still present. Queue remains pending." }, 502);
    }

    const markQuery = new URLSearchParams({
      id: "eq." + RETENTION_TEST_QUEUE_ID,
      request_id: "eq." + RETENTION_TEST_REQUEST_ID,
      deleted_at: "is.null"
    });
    const marked = await fetch(
      `${SUPABASE_URL}/rest/v1/translation_storage_deletion_queue?${markQuery.toString()}`,
      {
        method: "PATCH",
        headers: supabaseHeaders(env.SUPABASE_SECRET_KEY, {
          "Content-Type": "application/json",
          "Prefer": "return=representation"
        }),
        body: JSON.stringify({
          deleted_at: new Date().toISOString(),
          object_path: null,
          last_error: null,
          last_attempt_at: new Date().toISOString()
        })
      }
    );
    if (!marked.ok) {
      return json({ error: "The dummy file is absent, but queue completion could not be recorded. It remains safe to retry." }, 502);
    }
    const markedRows = await marked.json();
    if (!Array.isArray(markedRows) || markedRows.length !== 1) {
      return json({ error: "The dummy file is absent, but the queue update was not confirmed." }, 502);
    }
    return json({
      success: true,
      test_scope: "Only queue item 1 / request 10 was processed.",
      storage_object_absent: true,
      queue_item_completed: true
    });
  } catch (error) {
    console.error("Dummy retention test failed:", error?.message || "unknown error");
    await recordRetentionQueueFailure(env, item.id, "Unexpected error during dummy-only retention test.");
    return json({ error: "The dummy-only test failed; the queue item remains pending where possible." }, 500);
  }
}

async function cleanupExpiredContent(env) {
  if (!env.SUPABASE_SECRET_KEY) {
    throw new Error("Retention cleanup is missing its Supabase service credential.");
  }

  const enabled = env.RETENTION_DELETE_ENABLED === "true";
  if (enabled) {
    const prepareResponse = await fetch(
      `${SUPABASE_URL}/rest/v1/rpc/prepare_expired_translation_content`,
      {
        method: "POST",
        headers: supabaseHeaders(env.SUPABASE_SECRET_KEY, {
          "Content-Type": "application/json"
        }),
        body: JSON.stringify({ p_batch_size: 100 })
      }
    );

    if (!prepareResponse.ok) {
      console.error("Retention preparation failed with status", prepareResponse.status);
      throw new Error("Could not safely prepare expired translation content.");
    }
    const prepared = await prepareResponse.json();
    console.log("Retention cleanup: content records prepared:", prepared?.[0]?.prepared_count ?? 0);
  } else {
    const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
    const query = new URLSearchParams({
      select: "id",
      status: "eq.Completed",
      delivered_at: "lt." + cutoff,
      limit: "100"
    });
    const dryRunResponse = await fetch(
      `${SUPABASE_URL}/rest/v1/translation_requests?${query.toString()}`,
      { headers: supabaseHeaders(env.SUPABASE_SECRET_KEY) }
    );
    if (!dryRunResponse.ok) {
      console.error("Retention dry-run lookup failed with status", dryRunResponse.status);
      throw new Error("Could not inspect expired translation content.");
    }
    const eligible = await dryRunResponse.json();
    console.log("Retention cleanup DRY RUN: eligible records found:", Array.isArray(eligible) ? eligible.length : 0);
    return;
  }

  const queueQuery = new URLSearchParams({
    select: "id,request_id,object_path",
    deleted_at: "is.null",
    order: "last_attempt_at.asc.nullsfirst,created_at.asc",
    limit: "100"
  });
  const queueResponse = await fetch(
    `${SUPABASE_URL}/rest/v1/translation_storage_deletion_queue?${queueQuery.toString()}`,
    { headers: supabaseHeaders(env.SUPABASE_SECRET_KEY) }
  );
  if (!queueResponse.ok) {
    console.error("Retention queue lookup failed with status", queueResponse.status);
    throw new Error("Could not inspect pending document deletions.");
  }

  const queuedObjects = await queueResponse.json();
  for (const item of queuedObjects) {
    try {
      if (!isSafeRetentionObjectPath(item.object_path)) {
        console.error("Retention queue item has an invalid object path; manual review required:", item.id);
        await recordRetentionQueueFailure(env, item.id, "Invalid object path; manual review required.");
        continue;
      }

      const listResponse = await fetch(
        `${SUPABASE_URL}/storage/v1/object/list/${BUCKET}`,
        {
          method: "POST",
          headers: supabaseHeaders(env.SUPABASE_SECRET_KEY, {
            "Content-Type": "application/json"
          }),
          body: JSON.stringify({
            prefix: item.object_path,
            limit: 100,
            offset: 0
          })
        }
      );

      if (!listResponse.ok) {
        console.error("Retention object lookup failed for queue item", item.id, "with status", listResponse.status);
        await recordRetentionQueueFailure(env, item.id, "Storage lookup failed; will retry.");
        continue;
      }

      const listedObjects = await listResponse.json();
      const objectExists = Array.isArray(listedObjects) &&
        listedObjects.some(object => object.name === item.object_path);

      if (objectExists) {
        const storageResponse = await fetch(
          `${SUPABASE_URL}/storage/v1/object/${BUCKET}`,
          {
            method: "DELETE",
            headers: supabaseHeaders(env.SUPABASE_SECRET_KEY, {
              "Content-Type": "application/json"
            }),
            body: JSON.stringify({ prefixes: [item.object_path] })
          }
        );

        if (!storageResponse.ok) {
          console.error("Retention storage deletion failed for queue item", item.id, "with status", storageResponse.status);
          await recordRetentionQueueFailure(env, item.id, "Storage deletion failed; will retry.");
          continue;
        }
      }

      const markQuery = new URLSearchParams({
        id: "eq." + item.id,
        deleted_at: "is.null"
      });
      const markResponse = await fetch(
        `${SUPABASE_URL}/rest/v1/translation_storage_deletion_queue?${markQuery.toString()}`,
        {
          method: "PATCH",
          headers: supabaseHeaders(env.SUPABASE_SECRET_KEY, {
            "Content-Type": "application/json",
            "Prefer": "return=representation"
          }),
          body: JSON.stringify({
            deleted_at: new Date().toISOString(),
            object_path: null,
            last_error: null,
            last_attempt_at: new Date().toISOString()
          })
        }
      );
      if (!markResponse.ok) {
        console.error("Retention queue completion update failed for item", item.id, "with status", markResponse.status);
        continue;
      }
      console.log("Retention storage deletion completed for queue item", item.id);
    } catch (error) {
      console.error("Retention queue item failed", item.id, error?.message || "unknown error");
      await recordRetentionQueueFailure(env, item.id, "Unexpected error while deleting storage object; will retry.");
    }
  }
}

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(cleanupExpiredContent(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/__retention-test/dummy-queue-item") {
      try {
        return await testOnlyDeleteKnownDummyQueueItem(request, env);
      } catch (error) {
        console.error("Dummy retention test handler error:", error?.message || "unknown");
        return json({ error: "The dummy-only test failed safely." }, 500);
      }
    }
    if (url.pathname === "/api/submit") {
      if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
      try {
        return await submitRequest(request, env);
      } catch (error) {
        console.error("Submission handler error:", error?.message || "unknown");
        return json({ error: "An unexpected error occurred. Please try again." }, 500);
      }
    }
    if (url.pathname === "/api/payment-info") {\n      if (request.method !== "POST") return json({error:"Method not allowed."},405);\n      try { return await getPaymentInfo(request,env); } catch(error) { console.error("Payment info error",error?.message||"unknown"); return json({error:"Unable to load payment information."},500); }\n    }\n    if (url.pathname === "/api/submit-receipt") {\n      if (request.method !== "POST") return json({error:"Method not allowed."},405);\n      try { return await submitPaymentReceipt(request,env); } catch(error) { console.error("Receipt submission error",error?.message||"unknown"); return json({error:"Receipt submission failed. Please try again."},500); }\n    }\n    if (url.pathname === "/api/track") {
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
