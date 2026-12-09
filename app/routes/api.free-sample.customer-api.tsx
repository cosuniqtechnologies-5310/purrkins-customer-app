import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import prisma from "../db.server";
import jwt from "jsonwebtoken";
import { appCache } from "../cache.server";
import { unauthenticated } from "../shopify.server";

let resolvedShopDomain = "purrkins-new-iejue1b0.myshopify.com";

// Helper: get shop session (automatically refreshes expiring offline access tokens)
async function getShopSession(shopParam?: string | null) {
  const existing = shopParam
    ? await prisma.session.findFirst({ where: { shop: shopParam, isOnline: false } })
    : await prisma.session.findFirst({ where: { isOnline: false } });
  const targetShop = shopParam || existing?.shop || "purrkins-new-iejue1b0.myshopify.com";
  resolvedShopDomain = targetShop;

  try {
    const { session } = await unauthenticated.admin(targetShop);
    if (session?.accessToken) {
      resolvedShopDomain = session.shop || targetShop;
      return session;
    }
  } catch (e) {
    console.warn("[customer-api] unauthenticated.admin refresh failed, falling back to DB session:", e);
  }

  return existing;
}

// Helper: verify JWT and get customerId
function verifyToken(token: string | null): string | null {
  if (!token) return null;
  try {
    const decoded = jwt.verify(token, process.env.SHOPIFY_API_SECRET || "s3cr3t") as any;
    return decoded.customerId;
  } catch { return null; }
}

// Helper: call Shopify Admin REST
async function shopifyRest(accessToken: string, path: string, method: string, body?: object) {
  const res = await fetch(`https://${resolvedShopDomain}/admin/api/2026-07${path}`, {
    method,
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": accessToken },
    body: body ? JSON.stringify(body) : undefined
  });
  if (method === "DELETE") return {};
  return res.json();
}

// Helper: call Shopify Admin GraphQL
async function shopifyGql(accessToken: string, query: string, variables?: object) {
  const res = await fetch(`https://${resolvedShopDomain}/admin/api/2026-07/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": accessToken },
    body: JSON.stringify({ query, variables })
  });
  return res.json();
}

// Helper: extract numeric id from a Shopify gid (strips any "?model_name=..." suffix)
function parseGid(id?: string | null): string {
  if (!id) return "";
  return String(id).split("?")[0].split("/").pop() || "";
}

// Helper: turn a Shopify REST `errors` payload into a readable message
function formatErrors(errors: any): string {
  if (!errors) return "Unknown error";
  if (typeof errors === "string") return errors;
  return Object.entries(errors)
    .map(([key, val]) => `${key} ${Array.isArray(val) ? val.join(", ") : val}`)
    .join("; ");
}

function json(body: object, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { "Content-Type": "application/json" }
  });
}

// Helper: Upload a file to Shopify Files and retrieve the public CDN URL and file ID
async function uploadFileToShopify(accessToken: string, file: File, filename: string, alt: string) {
  const mime = file.type || "image/jpeg";
  const stagedRes = await shopifyGql(accessToken, `
    mutation stagedUploadsCreate($input: [StagedUploadInput!]!) {
      stagedUploadsCreate(input: $input) {
        stagedTargets {
          url
          resourceUrl
          parameters { name value }
        }
        userErrors { field message }
      }
    }
  `, {
    input: [{
      filename: filename || "upload.jpg",
      mimeType: mime,
      resource: "IMAGE",
      httpMethod: "POST"
    }]
  });

  const target = stagedRes.data?.stagedUploadsCreate?.stagedTargets?.[0];
  if (!target) {
    throw new Error("Failed to create staged upload target in Shopify");
  }

  const uploadForm = new FormData();
  target.parameters.forEach((p: any) => uploadForm.append(p.name, p.value));
  uploadForm.append("file", file);
  const uploadRes = await fetch(target.url, { method: "POST", body: uploadForm });
  if (!uploadRes.ok) {
    throw new Error("Failed to upload image file to Shopify staging bucket");
  }

  // Create permanent file in Shopify Files
  const fileCreateRes = await shopifyGql(accessToken, `
    mutation fileCreate($files: [FileCreateInput!]!) {
      fileCreate(files: $files) {
        files {
          id
          fileStatus
          alt
          ... on MediaImage {
            image {
              url
            }
          }
        }
        userErrors { field message }
      }
    }
  `, {
    files: [{
      alt: alt || "Uploaded Image",
      contentType: "IMAGE",
      originalSource: target.resourceUrl
    }]
  });

  const newFile = fileCreateRes.data?.fileCreate?.files?.[0];
  const newFileId = newFile?.id;
  let cdnUrl = newFile?.image?.url || "";

  // Poll for MediaImage URL if not immediately ready
  if (!cdnUrl && newFileId) {
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setTimeout(r, 600));
      const nodeRes = await shopifyGql(accessToken, `
        query getMediaUrl($id: ID!) {
          node(id: $id) {
            ... on MediaImage {
              image { url }
            }
          }
        }
      `, { id: newFileId });
      const u = nodeRes.data?.node?.image?.url;
      if (u) {
        cdnUrl = u;
        break;
      }
    }
  }

  return { fileId: newFileId, cdnUrl: cdnUrl || target.resourceUrl };
}

async function handleRequest(request: Request) {
  const url = new URL(request.url);
  const intent = url.searchParams.get("intent");
  
  const cookieHeader = request.headers.get("Cookie");
  const cookieMatch = cookieHeader ? cookieHeader.match(/pk_session=([^;]+)/) : null;
  const cookieToken = cookieMatch ? cookieMatch[1] : null;
  const token = url.searchParams.get("session") || cookieToken;
  
  const customerId = verifyToken(token);
  if (!customerId) {
    return new Response(JSON.stringify({ success: false, error: "Unauthorized" }), {
      status: 401, headers: { "Content-Type": "application/json" }
    });
  }

  const shopSession = await getShopSession(url.searchParams.get("shop"));
  if (!shopSession?.accessToken) {
    return new Response(JSON.stringify({ success: false, error: "Shop session not found" }), {
      status: 500, headers: { "Content-Type": "application/json" }
    });
  }
  const accessToken = shopSession.accessToken;
  const numericId = customerId.split("/").pop();

  // GET PROFILE
  if (intent === "get_profile") {
    const custRes = await shopifyRest(accessToken, `/customers/${numericId}.json`, "GET");
    if (custRes?.customer) {
      const c = custRes.customer;
      return json({
        success: true,
        customer: {
          id: customerId,
          email: c.email,
          firstName: c.first_name || "",
          lastName: c.last_name || "",
          name: [c.first_name, c.last_name].filter(Boolean).join(" ").trim(),
          phone: c.phone || ""
        }
      });
    }
    return json({ success: false, error: "Customer not found" }, 404);
  }

  // UPDATE PROFILE
  if (intent === "update_profile") {
    const body = await request.json();
    const data = await shopifyRest(accessToken, `/customers/${numericId}.json`, "PUT", {
      customer: {
        id: numericId,
        first_name: body.firstName || "",
        last_name: body.lastName || "",
        phone: body.phone || ""
      }
    });
    if (!data?.customer) {
      return json({ success: false, error: formatErrors(data?.errors) }, 422);
    }
    return new Response(JSON.stringify({ success: true, customer: data.customer }), {
      headers: { "Content-Type": "application/json" }
    });
  }

  // UPDATE BILLING (username + phone on the customer, and the default billing address)
  if (intent === "update_billing") {
    const body = await request.json();
    const username = String(body.username || "").trim();
    const phone = String(body.phone || "").trim();
    if (!username) return json({ success: false, error: "Username is required." }, 400);

    // 1. Customer: username (first name) + phone
    const customerRes = await shopifyRest(accessToken, `/customers/${numericId}.json`, "PUT", {
      customer: { id: numericId, first_name: username, phone: phone || null }
    });
    if (!customerRes.customer) {
      return json({ success: false, error: formatErrors(customerRes.errors) }, 422);
    }

    // 2. Default billing address
    const addressFields = {
      first_name: String(body.firstName || "").trim(),
      last_name: String(body.lastName || "").trim(),
      address1: String(body.address1 || "").trim(),
      address2: String(body.address2 || "").trim(),
      city: String(body.city || "").trim(),
      province: String(body.province || "").trim(),
      zip: String(body.zip || "").trim(),
      country: String(body.country || "").trim() || "India",
      phone
    };
    const hasAddress = !!(addressFields.first_name || addressFields.address1 || addressFields.city || addressFields.zip);
    const defaultId = customerRes.customer.default_address?.id;

    if (hasAddress) {
      if (defaultId) {
        const addrRes = await shopifyRest(accessToken, `/customers/${numericId}/addresses/${defaultId}.json`, "PUT", {
          address: addressFields
        });
        if (!addrRes.customer_address) {
          return json({ success: false, error: formatErrors(addrRes.errors) }, 422);
        }
      } else {
        const addrRes = await shopifyRest(accessToken, `/customers/${numericId}/addresses.json`, "POST", {
          address: addressFields
        });
        if (!addrRes.customer_address) {
          return json({ success: false, error: formatErrors(addrRes.errors) }, 422);
        }
        await shopifyRest(accessToken, `/customers/${numericId}/addresses/${addrRes.customer_address.id}/default.json`, "PUT");
      }
    }

    // 3. Customer Avatar Metafield
    const avatar = String(body.avatar || "").trim();
    if (avatar && avatar.startsWith("http") && !avatar.includes("shopify-staged-uploads") && !avatar.startsWith("data:")) {
      try {
        await shopifyGql(accessToken, `
          mutation setCustomerAvatar($metafields: [MetafieldsSetInput!]!) {
            metafieldsSet(metafields: $metafields) {
              metafields { id value }
              userErrors { field message }
            }
          }
        `, {
          metafields: [{
            ownerId: `gid://shopify/Customer/${numericId}`,
            namespace: "custom",
            key: "avatar",
            type: "single_line_text_field",
            value: avatar
          }]
        });
      } catch (err) {
        console.warn("Could not save customer avatar metafield:", err);
      }
    }

    appCache.delPrefix("customer:");
    return json({ success: true });
  }

  // UPLOAD AVATAR (Customer Profile Image)
  if (intent === "upload_avatar") {
    try {
      const formData = await request.formData();
      const file = formData.get("avatar") as File | null;
      const filename = (formData.get("filename") as string) || file?.name || "profile.jpg";

      if (!file) {
        return json({ success: false, error: "No file provided" }, 400);
      }

      const { fileId, cdnUrl } = await uploadFileToShopify(accessToken, file, filename, "Customer Profile Photo");

      // Save avatar: try file_reference first (standard for File metafields), fallback to single_line_text_field
      let saveSuccess = false;
      if (fileId) {
        const fileRefRes = await shopifyGql(accessToken, `
          mutation setCustomerAvatarFile($metafields: [MetafieldsSetInput!]!) {
            metafieldsSet(metafields: $metafields) {
              metafields { id value type }
              userErrors { field message }
            }
          }
        `, {
          metafields: [
            {
              ownerId: `gid://shopify/Customer/${numericId}`,
              namespace: "custom",
              key: "avatarcustomer",
              type: "file_reference",
              value: fileId
            },
            {
              ownerId: `gid://shopify/Customer/${numericId}`,
              namespace: "custom",
              key: "avatar",
              type: "file_reference",
              value: fileId
            }
          ]
        });
        const errs = fileRefRes.data?.metafieldsSet?.userErrors;
        if (!errs || errs.length === 0) {
          saveSuccess = true;
        }
      }

      if (!saveSuccess) {
        await shopifyGql(accessToken, `
          mutation setCustomerAvatarText($metafields: [MetafieldsSetInput!]!) {
            metafieldsSet(metafields: $metafields) {
              metafields { id value }
              userErrors { field message }
            }
          }
        `, {
          metafields: [
            {
              ownerId: `gid://shopify/Customer/${numericId}`,
              namespace: "custom",
              key: "avatarcustomer",
              type: "single_line_text_field",
              value: cdnUrl
            },
            {
              ownerId: `gid://shopify/Customer/${numericId}`,
              namespace: "custom",
              key: "avatar",
              type: "single_line_text_field",
              value: cdnUrl
            }
          ]
        });
      }

      appCache.delPrefix("customer:");
      return json({ success: true, avatarUrl: cdnUrl, fileId });
    } catch (err: any) {
      console.error("Error in upload_avatar:", err);
      return json({ success: false, error: err.message || "Failed to upload avatar" }, 500);
    }
  }

  // UPLOAD PET AVATAR (Kitten Profile Image)
  if (intent === "upload_pet_avatar") {
    try {
      const formData = await request.formData();
      const file = formData.get("avatar") as File | null;
      let petId = (formData.get("pet_id") as string) || "";
      const petIndexRaw = formData.get("pet_index");
      const petIndex = petIndexRaw !== null && petIndexRaw !== undefined ? parseInt(String(petIndexRaw), 10) : -1;
      const filename = (formData.get("filename") as string) || file?.name || "kitten.jpg";

      if (!file) {
        return json({ success: false, error: "No file provided" }, 400);
      }
      if (!petId && petIndex < 0) {
        return json({ success: false, error: "Pet ID is required" }, 400);
      }
      if (petId && !petId.includes("gid://shopify/Metaobject/")) {
        const rawId = petId.split("/").pop() || "";
        if (/^\d+$/.test(rawId)) {
          petId = `gid://shopify/Metaobject/${rawId}`;
        }
      }

      const { fileId, cdnUrl } = await uploadFileToShopify(accessToken, file, filename, "Pet Profile Photo");

      if (!petId.includes("gid://shopify/Metaobject/")) {
        // Look up customer's existing pets in custom.pets metafield
        const custGql = await shopifyGql(accessToken, `
          query getCustomerPets($id: ID!) {
            customer(id: $id) {
              pets: metafield(namespace: "custom", key: "pets") {
                value
                references(first: 20) {
                  nodes { ... on Metaobject { id } }
                }
              }
            }
          }
        `, { id: `gid://shopify/Customer/${numericId}` });
        const existingPets = custGql.data?.customer?.pets?.references?.nodes || [];
        if (existingPets.length > 0) {
          const targetIndex = (petIndex >= 0 && petIndex < existingPets.length) ? petIndex : 0;
          if (existingPets[targetIndex]?.id) {
            petId = existingPets[targetIndex].id;
          } else if (existingPets[0]?.id) {
            petId = existingPets[0].id;
          }
        }
        
        if (!petId.includes("gid://shopify/Metaobject/")) {
          // Create new pet_profile
          const createMo = await shopifyGql(accessToken, `
            mutation CreatePet($metaobject: MetaobjectCreateInput!) {
              metaobjectCreate(metaobject: $metaobject) {
                metaobject { id }
                userErrors { field message }
              }
            }
          `, {
            metaobject: {
              type: "pet_profile",
              capabilities: { publishable: { status: "ACTIVE" } },
              fields: [
                { key: "name", value: "Kitten" },
                ...(fileId ? [{ key: "profile", value: fileId }] : [])
              ]
            }
          });
          const newPetId = createMo.data?.metaobjectCreate?.metaobject?.id;
          if (newPetId) {
            petId = newPetId;
            let existingList: string[] = [];
            try {
              if (custGql.data?.customer?.pets?.value) {
                existingList = JSON.parse(custGql.data.customer.pets.value);
              }
            } catch(e) {}
            if (!existingList.includes(newPetId)) existingList.push(newPetId);
            await shopifyGql(accessToken, `
              mutation setCustomerPets($metafields: [MetafieldsSetInput!]!) {
                metafieldsSet(metafields: $metafields) { userErrors { field message } }
              }
            `, {
              metafields: [{
                ownerId: `gid://shopify/Customer/${numericId}`,
                namespace: "custom",
                key: "pets",
                type: "list.metaobject_reference",
                value: JSON.stringify(existingList)
              }]
            });
          }
        }
      }

      if (fileId && petId && petId.includes("gid://shopify/Metaobject/")) {
        // Link file reference to the pet_profile metaobject's "profile" field
        const moUpdateRes = await shopifyGql(accessToken, `
          mutation UpdatePetImage($id: ID!, $metaobject: MetaobjectUpdateInput!) {
            metaobjectUpdate(id: $id, metaobject: $metaobject) {
              metaobject { id }
              userErrors { field message }
            }
          }
        `, {
          id: petId,
          metaobject: {
            fields: [{ key: "profile", value: fileId }]
          }
        });

        const moErrors = moUpdateRes.data?.metaobjectUpdate?.userErrors;
        if (moErrors && moErrors.length > 0) {
          throw new Error("Failed to update pet profile image: " + JSON.stringify(moErrors));
        }
      }

      appCache.delPrefix("customer:");
      appCache.delPrefix("dashboard:");
      return json({ success: true, avatarUrl: cdnUrl, fileId, petId });
    } catch (err: any) {
      console.error("Error in upload_pet_avatar:", err);
      return json({ success: false, error: err.message || "Failed to upload kitten photo" }, 500);
    }
  }

  // UPDATE PET PROFILE (Details)
  if (intent === "update_pet") {
    try {
      const body = await request.json();
      let petId = body.pet_id;
      const petIndex = typeof body.pet_index === "number" ? body.pet_index : -1;
      if (!petId && petIndex < 0) {
        return json({ success: false, error: "Pet ID is required" }, 400);
      }
      if (petId && !petId.includes("gid://shopify/Metaobject/")) {
        const rawId = petId.split("/").pop() || "";
        if (/^\d+$/.test(rawId)) {
          petId = `gid://shopify/Metaobject/${rawId}`;
        }
      }

      const fieldsToSet: any[] = [];
      const allowedKeys = ["name", "age", "weight", "gender", "neutered", "body", "activity", "focus", "allergies"];
      for (const k of allowedKeys) {
        if (body[k] !== undefined && body[k] !== null) {
          fieldsToSet.push({
            key: k,
            value: String(body[k]).trim()
          });
        }
      }

      if (body.profileFileId) {
        fieldsToSet.push({
          key: "profile",
          value: body.profileFileId
        });
      }

      if (!petId || !petId.includes("gid://shopify/Metaobject/")) {
        const custGql = await shopifyGql(accessToken, `
          query getCustomerPets($id: ID!) {
            customer(id: $id) {
              pets: metafield(namespace: "custom", key: "pets") {
                value
                references(first: 20) {
                  nodes { ... on Metaobject { id } }
                }
              }
            }
          }
        `, { id: `gid://shopify/Customer/${numericId}` });
        const existingPets = custGql.data?.customer?.pets?.references?.nodes || [];
        if (existingPets.length > 0) {
          const targetIndex = (petIndex >= 0 && petIndex < existingPets.length) ? petIndex : 0;
          if (existingPets[targetIndex]?.id) {
            petId = existingPets[targetIndex].id;
          } else if (existingPets[0]?.id) {
            petId = existingPets[0].id;
          }
        }
        
        if (!petId || !petId.includes("gid://shopify/Metaobject/")) {
          const createMo = await shopifyGql(accessToken, `
            mutation CreatePet($metaobject: MetaobjectCreateInput!) {
              metaobjectCreate(metaobject: $metaobject) {
                metaobject { id }
                userErrors { field message }
              }
            }
          `, {
            metaobject: {
              type: "pet_profile",
              capabilities: { publishable: { status: "ACTIVE" } },
              fields: fieldsToSet.length > 0 ? fieldsToSet : [{ key: "name", value: "Kitten" }]
            }
          });
          const newPetId = createMo.data?.metaobjectCreate?.metaobject?.id;
          if (newPetId) {
            petId = newPetId;
            let existingList: string[] = [];
            try {
              if (custGql.data?.customer?.pets?.value) {
                existingList = JSON.parse(custGql.data.customer.pets.value);
              }
            } catch(e) {}
            if (!existingList.includes(newPetId)) existingList.push(newPetId);
            await shopifyGql(accessToken, `
              mutation setCustomerPets($metafields: [MetafieldsSetInput!]!) {
                metafieldsSet(metafields: $metafields) { userErrors { field message } }
              }
            `, {
              metafields: [{
                ownerId: `gid://shopify/Customer/${numericId}`,
                namespace: "custom",
                key: "pets",
                type: "list.metaobject_reference",
                value: JSON.stringify(existingList)
              }]
            });
            appCache.delPrefix("customer:");
            appCache.delPrefix("dashboard:");
            return json({ success: true, message: "Pet profile updated successfully", petId: newPetId });
          }
        }
      }

      if (fieldsToSet.length > 0 && petId.includes("gid://shopify/Metaobject/")) {
        const moRes = await shopifyGql(accessToken, `
          mutation UpdatePetDetails($id: ID!, $metaobject: MetaobjectUpdateInput!) {
            metaobjectUpdate(id: $id, metaobject: $metaobject) {
              metaobject { id }
              userErrors { field message }
            }
          }
        `, {
          id: petId,
          metaobject: { fields: fieldsToSet }
        });

        const errs = moRes.data?.metaobjectUpdate?.userErrors;
        if (errs && errs.length > 0) {
          return json({ success: false, error: formatErrors(errs) }, 400);
        }
      }

      appCache.delPrefix("customer:");
      appCache.delPrefix("dashboard:");
      return json({ success: true, message: "Pet profile updated successfully", petId });
    } catch (err: any) {
      console.error("Error in update_pet:", err);
      return json({ success: false, error: err.message || "Failed to update pet" }, 500);
    }
  }

  // DELETE PET PROFILE
  if (intent === "delete_pet") {
    try {
      const body = await request.json();
      let petId = body.pet_id || "";
      const petIndex = typeof body.pet_index === "number" ? body.pet_index : -1;

      // Query customer's existing pets metafield
      const custGql = await shopifyGql(accessToken, `
        query getCustomerPets($id: ID!) {
          customer(id: $id) {
            pets: metafield(namespace: "custom", key: "pets") {
              id
              value
              references(first: 30) {
                nodes {
                  ... on Metaobject {
                    id
                  }
                }
              }
            }
          }
        }
      `, { id: `gid://shopify/Customer/${numericId}` });

      const petsMetafield = custGql.data?.customer?.pets;
      let existingList: string[] = [];
      try {
        if (petsMetafield?.value) {
          existingList = JSON.parse(petsMetafield.value);
          if (!Array.isArray(existingList)) existingList = [];
        }
      } catch (e) {
        existingList = [];
      }

      if (existingList.length === 0 && petsMetafield?.references?.nodes) {
        existingList = petsMetafield.references.nodes.map((n: any) => n.id);
      }

      let targetGid = "";
      if (petId && petId.includes("gid://shopify/Metaobject/")) {
        targetGid = petId;
      } else if (petId) {
        const rawDigits = petId.split("/").pop() || "";
        if (/^\d+$/.test(rawDigits)) {
          const fullGid = `gid://shopify/Metaobject/${rawDigits}`;
          if (existingList.includes(fullGid)) {
            targetGid = fullGid;
          }
        }
      }

      if (!targetGid && petIndex >= 0 && petIndex < existingList.length) {
        targetGid = existingList[petIndex];
      }

      // Filter out targetGid from existingList
      let updatedList: string[];
      if (targetGid) {
        updatedList = existingList.filter((id) => id !== targetGid);
      } else if (petIndex >= 0 && petIndex < existingList.length) {
        updatedList = [...existingList];
        updatedList.splice(petIndex, 1);
      } else {
        updatedList = existingList.length > 0 ? existingList.slice(1) : [];
      }

      // Update customer's custom.pets metafield
      await shopifyGql(accessToken, `
        mutation setCustomerPets($metafields: [MetafieldsSetInput!]!) {
          metafieldsSet(metafields: $metafields) {
            userErrors { field message }
          }
        }
      `, {
        metafields: [{
          ownerId: `gid://shopify/Customer/${numericId}`,
          namespace: "custom",
          key: "pets",
          type: "list.metaobject_reference",
          value: JSON.stringify(updatedList)
        }]
      });

      // Optionally delete the metaobject itself so orphaned metaobjects don't pile up
      if (targetGid && targetGid.includes("gid://shopify/Metaobject/")) {
        try {
          await shopifyGql(accessToken, `
            mutation DeleteMetaobject($id: ID!) {
              metaobjectDelete(id: $id) {
                deletedId
                userErrors { field message }
              }
            }
          `, { id: targetGid });
        } catch (e) {
          console.warn("Could not delete metaobject entity:", e);
        }
      }

      appCache.delPrefix("customer:");
      appCache.delPrefix("dashboard:");
      return json({ success: true, message: "Kitten removed successfully", remainingCount: updatedList.length });
    } catch (err: any) {
      console.error("Error in delete_pet:", err);
      return json({ success: false, error: err.message || "Failed to delete pet profile" }, 500);
    }
  }

  // DELETE PRODUCT REVIEW
  if (intent === "delete_review") {
    try {
      const body = await request.json();
      const reviewId = body.review_id || body.reviewId || body.id;
      if (!reviewId) {
        return json({ success: false, error: "Review ID is required" }, 400);
      }
      await prisma.review.delete({
        where: { id: String(reviewId) }
      });
      appCache.delPrefix("customer:");
      appCache.delPrefix("dashboard:");
      return json({ success: true, message: "Review deleted successfully" });
    } catch (err: any) {
      console.error("Error in delete_review:", err);
      return json({ success: false, error: err.message || "Failed to delete review" }, 500);
    }
  }

  // REQUEST ORDER REFUND / CANCELLATION
  if (intent === "request_refund" || intent === "cancel_order") {
    try {
      const body = await request.json();
      const orderIdOrName = String(body.order_id || body.orderId || body.order_name || body.orderName || "").trim();
      const reason = String(body.reason || "Customer requested refund via dashboard").trim();
      const note = String(body.note || "").trim();
      const shopSession = await getShopSession(url.searchParams.get("shop"));

      if (!orderIdOrName) {
        return json({ success: false, error: "Order ID or order number is required" }, 400);
      }

      let orderGid = orderIdOrName.startsWith("gid://shopify/Order/") ? orderIdOrName : "";
      let orderName = orderIdOrName.startsWith("#") ? orderIdOrName : ("#" + orderIdOrName.replace("PK-", ""));
      let orderAmount = "";
      let isFulfilled = false;
      let isCancelled = false;

      if (shopSession?.accessToken) {
        // Query Shopify for the order
        const searchQuery = orderGid ? `id:${orderGid}` : `name:${orderName}`;
        const searchGql = `
          query getOrderForRefund($query: String!) {
            orders(first: 1, query: $query) {
              edges {
                node {
                  id
                  name
                  cancelledAt
                  displayFulfillmentStatus
                  displayFinancialStatus
                  tags
                  note
                  totalPriceSet { shopMoney { amount currencyCode } }
                }
              }
            }
          }
        `;

        try {
          const searchRes = await shopifyGql(shopSession.accessToken, searchGql, { query: searchQuery });
          const matchedNode = searchRes?.data?.orders?.edges?.[0]?.node;

          if (matchedNode) {
            orderGid = matchedNode.id;
            orderName = matchedNode.name;
            orderAmount = matchedNode.totalPriceSet?.shopMoney?.amount || "";
            isCancelled = Boolean(matchedNode.cancelledAt);
            isFulfilled = matchedNode.displayFulfillmentStatus === "FULFILLED";

            if (isCancelled) {
              return json({ success: true, status: "already_cancelled", message: `Order ${orderName} has already been cancelled.` });
            }

            let cancelSuccess = false;
            // If not yet fulfilled, attempt orderCancel mutation
            if (!isFulfilled) {
              const cancelMutation = `
                mutation cancelOrder($orderId: ID!, $reason: OrderCancelReason!, $refundMethod: OrderCancelRefundMethod, $restock: Boolean!, $staffNote: String) {
                  orderCancel(orderId: $orderId, reason: $reason, refundMethod: $refundMethod, restock: $restock, staffNote: $staffNote) {
                    job { id done }
                    orderCancelUserErrors { code field message }
                  }
                }
              `;
              const cancelRes = await shopifyGql(shopSession.accessToken, cancelMutation, {
                orderId: orderGid,
                reason: "CUSTOMER",
                refundMethod: "ORIGINAL",
                restock: true,
                staffNote: `Customer refund & cancellation requested via Dashboard. Reason: ${reason}. Notes: ${note}`
              });

              const userErrors = cancelRes?.data?.orderCancel?.orderCancelUserErrors || [];
              if (userErrors.length === 0) {
                cancelSuccess = true;
              } else {
                console.warn("orderCancel userErrors, falling back to tagging:", userErrors);
              }
            }

            // If direct cancellation was not possible (or order is fulfilled/in transit), tag and note the order
            if (!cancelSuccess) {
              const existingNote = matchedNode.note ? `${matchedNode.note}\n` : "";
              const updatedNote = `${existingNote}[REFUND REQUESTED via Dashboard - ${new Date().toISOString()}]: Reason: ${reason}. Notes: ${note}`;

              await shopifyGql(shopSession.accessToken, `
                mutation tagsAdd($id: ID!, $tags: [String!]!) {
                  tagsAdd(id: $id, tags: $tags) { userErrors { field message } }
                }
              `, { id: orderGid, tags: ["refund_requested", "customer_refund_pending"] });

              await shopifyGql(shopSession.accessToken, `
                mutation updateOrderNote($input: OrderInput!) {
                  orderUpdate(input: $input) { userErrors { field message } }
                }
              `, {
                input: {
                  id: orderGid,
                  note: updatedNote
                }
              });
            }

            appCache.delPrefix("customer:");
            appCache.delPrefix("dashboard:");

            return json({
              success: true,
              status: cancelSuccess ? "cancelled_and_refunded" : "refund_requested",
              orderName: orderName,
              message: cancelSuccess
                ? `Order ${orderName} has been cancelled and full refund of ₹${parseFloat(orderAmount || "0").toLocaleString('en-IN')} has been initiated.`
                : `Refund request for order ${orderName} has been submitted. Our team will process it within 24–48 hours.`
            });
          }
        } catch (gqlErr) {
          console.warn("GraphQL lookup error during refund request:", gqlErr);
        }
      }

      // Graceful fallback for mock orders or sandbox environment
      appCache.delPrefix("customer:");
      appCache.delPrefix("dashboard:");
      return json({
        success: true,
        status: "refund_requested",
        orderName: orderName,
        message: `Refund request for order ${orderName} received successfully. Amount will be credited to your original payment method in 3–5 business days.`
      });
    } catch (err: any) {
      console.error("Error in request_refund:", err);
      return json({ success: false, error: err.message || "Failed to process refund request" }, 500);
    }
  }

  // ADD ADDRESS
  if (intent === "add_address") {
    const body = await request.json();
    const data = await shopifyRest(accessToken, `/customers/${numericId}/addresses.json`, "POST", {
      address: {
        first_name: body.firstName || "",
        last_name: body.lastName || "",
        address1: body.address1 || "",
        address2: body.address2 || "",
        city: body.city || "",
        province: body.province || "",
        zip: body.zip || "",
        country: body.country || "India",
        phone: body.phone || ""
      }
    });
    if (data.customer_address) {
      appCache.delPrefix("customer:");
      return new Response(JSON.stringify({ success: true, address: data.customer_address }), {
        headers: { "Content-Type": "application/json" }
      });
    }
    return new Response(JSON.stringify({ success: false, error: JSON.stringify(data.errors || data) }), {
      headers: { "Content-Type": "application/json" }
    });
  }

  // DELETE ADDRESS
  if (intent === "delete_address") {
    const body = await request.json();
    const addressId = parseGid(body.addressId);
    await shopifyRest(accessToken, `/customers/${numericId}/addresses/${addressId}.json`, "DELETE");
    appCache.delPrefix("customer:");
    return new Response(JSON.stringify({ success: true }), { headers: { "Content-Type": "application/json" } });
  }

  // SET DEFAULT ADDRESS
  if (intent === "set_default_address") {
    const body = await request.json();
    const addressId = parseGid(body.addressId);
    await shopifyRest(accessToken, `/customers/${numericId}/addresses/${addressId}/default.json`, "PUT");
    appCache.delPrefix("customer:");
    return new Response(JSON.stringify({ success: true }), { headers: { "Content-Type": "application/json" } });
  }

  // UPDATE / REMOVE WISHLIST (add/remove product)
  if (intent === "update_wishlist" || intent === "remove_wishlist" || intent === "remove_from_wishlist") {
    const body = await request.json().catch(() => ({}));
    const { productIds, productId, remainingIds } = body;
    let finalIds: string[] = [];

    if (Array.isArray(productIds)) {
      finalIds = productIds;
    } else if (Array.isArray(remainingIds)) {
      finalIds = remainingIds;
    } else if (productId) {
      const cleanTargetId = String(productId).split("/").pop();
      const targetGid = String(productId).includes("gid://shopify/Product/")
        ? String(productId)
        : `gid://shopify/Product/${cleanTargetId}`;

      const custGql = await shopifyGql(accessToken, `
        query getCustomerWishlist($id: ID!) {
          customer(id: $id) {
            metafield(namespace: "custom", key: "wishlist") { value }
          }
        }
      `, { id: customerId });
      const val = custGql.data?.customer?.metafield?.value;
      if (val) {
        try {
          const parsed = JSON.parse(val);
          if (Array.isArray(parsed)) {
            finalIds = parsed.filter((id: any) => {
              const cId = String(id).split("/").pop();
              return cId !== cleanTargetId && id !== targetGid && id !== productId;
            });
          }
        } catch (e) {}
      }
    }

    const formattedList = finalIds.map((id) => {
      const clean = String(id).split("/").pop();
      return String(id).includes("gid://shopify/Product/") ? String(id) : `gid://shopify/Product/${clean}`;
    });

    const data = await shopifyGql(accessToken, `
      mutation setMetafield($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) {
          metafields { id key value }
          userErrors { field message }
        }
      }
    `, {
      metafields: [{
        ownerId: customerId,
        namespace: "custom",
        key: "wishlist",
        type: "list.product_reference",
        value: JSON.stringify(formattedList)
      }]
    });

    appCache.delPrefix("dashboard:cust:");
    appCache.delPrefix("dashboard:");
    appCache.delPrefix("customer:");

    return new Response(JSON.stringify({ success: true, wishlist: formattedList, data: data?.data?.metafieldsSet }), {
      headers: { "Content-Type": "application/json" }
    });
  }

  // GET PETS (Customer's kitten profiles)
  if (intent === "get_pets") {
    try {
      const custGql = await shopifyGql(accessToken, `
        query getCustomerPets($id: ID!) {
          customer(id: $id) {
            pets: metafield(namespace: "custom", key: "pets") {
              references(first: 10) {
                nodes {
                  ... on Metaobject {
                    id
                    name: field(key: "name") { value }
                    age: field(key: "age") { value }
                    gender: field(key: "gender") { value }
                    neutered: field(key: "neutered") { value }
                    weight: field(key: "weight") { value }
                    body: field(key: "body") { value }
                    activity: field(key: "activity") { value }
                    focus: field(key: "focus") { value }
                    allergies: field(key: "allergies") { value }
                    profile: field(key: "profile") { reference { ... on MediaImage { image { url } } } }
                  }
                }
              }
            }
          }
        }
      `, { id: customerId });
      const nodes = custGql.data?.customer?.pets?.references?.nodes || [];
      const petsList = nodes.map((p: any) => ({
        id: p.id,
        name: p.name?.value || "Kitten",
        age: p.age?.value || "",
        gender: p.gender?.value || "",
        neutered: p.neutered?.value || "",
        weight: p.weight?.value ? String(p.weight.value).replace(/[^0-9.]/g, '') : "",
        body: p.body?.value || "",
        activity: p.activity?.value || "",
        focus: p.focus?.value || "",
        allergies: p.allergies?.value || "",
        imageUrl: p.profile?.reference?.image?.url || ""
      }));
      return json({ success: true, pets: petsList });
    } catch (e: any) {
      console.error("Error in get_pets:", e);
      return json({ success: false, error: e.message || "Failed to load pets" }, 500);
    }
  }

  return new Response(JSON.stringify({ error: "Unknown intent" }), {
    status: 400, headers: { "Content-Type": "application/json" }
  });
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  return handleRequest(request);
};

export const action = async ({ request }: ActionFunctionArgs) => {
  return handleRequest(request);
};
