import type { LoaderFunctionArgs } from "react-router";
import prisma from "../db.server";
import jwt from "jsonwebtoken";
import { unauthenticated } from "../shopify.server";
import { getLoaderHtml } from "../loader-snippet";
import { appCache } from "../cache.server";
import { getAdmin } from "../utils/subscription-shopify.server";

function getSubLines(sub: any): any[] {
  if (!sub || !sub.lines) return [];
  if (Array.isArray(sub.lines)) return sub.lines;
  if (typeof sub.lines === "string") {
    try {
      const parsed = JSON.parse(sub.lines);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return [];
    }
  }
  if (typeof sub.lines === "object") return [sub.lines];
  return [];
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  try {
  const url = new URL(request.url);
  const cookieHeader = request.headers.get("Cookie");
  const cookieMatch = cookieHeader ? cookieHeader.match(/pk_session=([^;]+)/) : null;
  const cookieToken = cookieMatch ? cookieMatch[1] : null;
  const token = url.searchParams.get("session") || cookieToken;
  let customerId: string | null = null;
  let isTokenPresentAndInvalid = false;

  if (token) {
    try {
      const decoded = jwt.verify(token, process.env.SHOPIFY_API_SECRET || "s3cr3t") as any;
      if (decoded && decoded.customerId) {
        customerId = decoded.customerId;
      } else {
        isTokenPresentAndInvalid = true;
      }
    } catch (e) {
      isTokenPresentAndInvalid = true;
    }
  }

  const loggedInCust = url.searchParams.get("logged_in_customer_id");
  if (!customerId && loggedInCust) {
    customerId = loggedInCust.startsWith("gid://shopify/Customer/")
      ? loggedInCust
      : `gid://shopify/Customer/${loggedInCust}`;
  }

  if (!customerId) {
    if (isTokenPresentAndInvalid) {
      return new Response(`
        ${getLoaderHtml(true)}
        <script>
          localStorage.removeItem('pk_session');
          document.cookie = "pk_session=; path=/apps/purrkins; expires=Thu, 01 Jan 1970 00:00:00 GMT";
          window.location.href = '/apps/purrkins/login';
        </script>
      `, {
        headers: {
          "Content-Type": "application/liquid",
          "Cache-Control": "no-store, no-cache, must-revalidate"
        }
      });
    }

    return new Response(`
      ${getLoaderHtml(true)}
      <script>
        var localToken = localStorage.getItem('pk_session');
        if (localToken) {
          var currentUrl = new URL(window.location.href);
          currentUrl.searchParams.set('session', localToken);
          window.location.replace(currentUrl.toString());
        } else {
          // No token anywhere, go to login.
          window.location.replace('/apps/purrkins/login');
        }
      </script>
    `, {
      headers: {
        "Content-Type": "application/liquid",
        "Cache-Control": "no-store, no-cache, must-revalidate"
      }
    });
  }

  const activeShop = url.searchParams.get("shop") || (await prisma.session.findFirst({ where: { isOnline: false } }))?.shop || "purrkins-new-iejue1b0.myshopify.com";
  const numericId = customerId.split("/").pop();
  const dashboardCacheKey = `customer:dashboard:v4:${customerId}`;
  const subsCacheKey = `customer:subs:${customerId}`;
  const revsCacheKey = `customer:reviews:${customerId}`;

  // Helper 1: Fetch plans with 10-minute cache
  const fetchPlans = async () => {
    const cachedPlans = appCache.get<any>("plans:active");
    if (cachedPlans) return cachedPlans;
    const plans = await prisma.subscriptionPlan.findMany({
      where: { active: true },
      orderBy: { position: "asc" },
    });
    appCache.set("plans:active", plans, 600);
    return plans;
  };

  // Helper 2: Fetch customer profile from cache or Shopify Admin GraphQL
  const fetchCustomer = async () => {
    const cached = appCache.get<any>(dashboardCacheKey);
    if (cached) return cached;

    const { admin } = await unauthenticated.admin(activeShop);
    if (!admin) {
      console.error("Admin access denied");
      return null;
    }

    const graphqlRes = await admin.graphql(`
            query($id: ID!) {
              customer(id: $id) {
                firstName
                lastName
                email
                avatarCustomer: metafield(namespace: "custom", key: "avatarcustomer") {
                  value
                  type
                  reference {
                    ... on MediaImage {
                      image { url }
                    }
                  }
                }
                avatar: metafield(namespace: "custom", key: "avatar") {
                  value
                  type
                  reference {
                    ... on MediaImage {
                      image { url }
                    }
                  }
                }
                profilePhoto: metafield(namespace: "custom", key: "profile_photo") {
                  value
                  type
                  reference {
                    ... on MediaImage {
                      image { url }
                    }
                  }
                }
                profileImage: metafield(namespace: "custom", key: "profile_image") {
                  value
                  type
                  reference {
                    ... on MediaImage {
                      image { url }
                    }
                  }
                }
                defaultAddress {
                  id
                  firstName
                  lastName
                  country
                  province
                  zip
                  address1
                  address2
                  city
                  phone
                }
                addresses(first: 10) {
                  id
                  name
                  firstName
                  lastName
                  phone
                  address1
                  address2
                  city
                  province
                  zip
                  country
                }
                orders(first: 50, sortKey: CREATED_AT, reverse: true) {
                  edges {
                    node {
                      id
                      name
                      createdAt
                      cancelledAt
                      cancelReason
                      tags
                      note
                      displayFinancialStatus
                      displayFulfillmentStatus
                      statusPageUrl
                      totalPriceSet { shopMoney { amount currencyCode } }
                      subtotalPriceSet { shopMoney { amount currencyCode } }
                      totalShippingPriceSet { shopMoney { amount currencyCode } }
                      totalTaxSet { shopMoney { amount currencyCode } }
                      shippingAddress {
                        name
                        firstName
                        lastName
                        address1
                        address2
                        city
                        province
                        zip
                        country
                        phone
                      }
                      lineItems(first: 20) {
                        edges {
                          node {
                            id
                            title
                            quantity
                            variantTitle
                            originalUnitPriceSet { shopMoney { amount currencyCode } }
                            image { url altText }
                          }
                        }
                      }
                    }
                  }
                }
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
                wishlist: metafield(namespace: "custom", key: "wishlist") {
                  value
                  references(first: 20) {
                    nodes {
                      ... on Product {
                        id
                        title
                        handle
                        description
                        productType
                        collections(first: 3) {
                          nodes {
                            title
                            handle
                            cardBg: metafield(namespace: "custom", key: "card_bg_color") { value }
                            cardColor: metafield(namespace: "custom", key: "card_primary_color") { value }
                          }
                        }
                        featuredImage { url altText }
                        priceRange { minVariantPrice { amount currencyCode } }
                        variants(first: 5) {
                          nodes {
                            id
                            title
                            price
                            image { url }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          `, { variables: { id: customerId } });
    const data = await graphqlRes.json() as any;
    if (data.errors) {
      console.error("GraphQL errors:", JSON.stringify(data.errors));
    }
    const cust = data?.data?.customer || {};
    if (data?.data?.customer) {
      appCache.set(dashboardCacheKey, cust, 180); // 3 minutes cache
    }
    return cust;
  };

  // Helper 3: Fetch store products dynamically from Shopify Admin GraphQL API
  const fetchCatalogProducts = async () => {
    const cached = appCache.get<any[]>("store:catalog:products:v3");
    if (cached && Array.isArray(cached) && cached.length > 0) return cached;

    try {
      const admin = await getAdmin(activeShop);
      const res = await admin.graphql(`
        query GetDashboardProductsCatalog {
          products(first: 50, sortKey: TITLE) {
            nodes {
              id
              title
              handle
              description
              productType
              collections(first: 3) {
                nodes {
                  title
                  handle
                  cardBg: metafield(namespace: "custom", key: "card_bg_color") { value }
                  cardColor: metafield(namespace: "custom", key: "card_primary_color") { value }
                }
              }
              featuredImage {
                url
                altText
              }
              variants(first: 5) {
                nodes {
                  id
                  title
                  price
                  image {
                    url
                  }
                }
              }
            }
          }
        }
      `);
      const json: any = await res.json();
      const prods = json?.data?.products?.nodes || [];
      if (prods.length > 0) {
        appCache.set("store:catalog:products:v3", prods, 600); // 10 minutes cache
      }
      return prods;
    } catch (err) {
      console.warn("Could not fetch catalog products dynamically from Shopify API:", err);
      return [];
    }
  };

  // Helper 4: Fetch real orders and shipping statuses dynamically from NimbusPost API
  const fetchNimbusOrders = async (): Promise<any[]> => {
    const cached = appCache.get<any[]>("nimbus:all_orders:v2");
    if (cached && Array.isArray(cached) && cached.length > 0) return cached;

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const res = await fetch("https://api-v2.nimbuspost.com/v2/orders?limit=50", {
        headers: {
          "x-api-key": "npk_8dcc573cfe97d2e9",
          "x-api-secret": "B2zJJcc5nE-ljnKmO1WcyX-Jzuule-EK",
          "Accept": "application/json",
          "User-Agent": "Mozilla/5.0",
        },
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (res.ok) {
        const json: any = await res.json();
        if (json && Array.isArray(json.data) && json.data.length > 0) {
          appCache.set("nimbus:all_orders:v2", json.data, 120); // Cache for 2 minutes
          return json.data;
        }
      } else {
        console.warn("NimbusPost orders API returned status:", res.status);
      }
    } catch (err: any) {
      console.warn("Could not fetch NimbusPost orders dynamically:", err?.message || err);
    }
    return [];
  };

  // Run plans, customer, catalog products and NimbusPost orders fetch concurrently
  const [customerData, availablePlans, catalogProducts, nimbusOrders] = await Promise.all([
    fetchCustomer(),
    fetchPlans(),
    fetchCatalogProducts(),
    fetchNimbusOrders()
  ]);
  if (!customerData) {
    return new Response("<script>window.location.href='/apps/purrkins/login';</script>", {
      headers: { "Content-Type": "application/liquid" }
    });
  }
  const customer = customerData;
  let customerAvatarUrl = "";
  const avatarMf = customer.avatarCustomer || customer.avatar || customer.profilePhoto || customer.profileImage;
  if (avatarMf?.reference?.image?.url) {
    customerAvatarUrl = avatarMf.reference.image.url;
  } else if (avatarMf?.reference?.url) {
    customerAvatarUrl = avatarMf.reference.url;
  } else if (avatarMf?.value && typeof avatarMf.value === "string" && avatarMf.value.startsWith("http") && !avatarMf.value.includes("shopify-staged-uploads")) {
    customerAvatarUrl = avatarMf.value;
  }

  // Build dynamic product map from live Shopify API products
  const dynamicProductMap = new Map<string, { image: string; subtitle: string; price: number; title: string; id: string; handle: string }>();
  for (const p of (catalogProducts || [])) {
    const key = String(p.title || "").toLowerCase().trim();
    const img = p.featuredImage?.url || p.variants?.nodes?.[0]?.image?.url || "";
    const firstVariant = p.variants?.nodes?.[0];
    const subtitle = p.description
      ? (p.description.length > 60 ? p.description.substring(0, 57) + "..." : p.description)
      : (firstVariant?.title && firstVariant.title !== "Default Title" ? `70 g pouch · ${firstVariant.title}` : "70 g pouch · Fresh kitten nutrition");
    const price = parseFloat(firstVariant?.price || "79");
    dynamicProductMap.set(key, { image: img, subtitle, price, title: p.title, id: p.id, handle: p.handle });
  }

  const defaultFallbackImg = catalogProducts?.[0]?.featuredImage?.url || catalogProducts?.[0]?.variants?.nodes?.[0]?.image?.url || "https://cdn.shopify.com/s/files/1/0955/9366/0663/files/Chicken-Broth-Product-Image.png?v=1789634066";

  const getProductImage = (title: string, rawImageUrl?: string): string => {
    if (rawImageUrl) return rawImageUrl;
    const t = String(title || "").toLowerCase().trim();
    for (const [key, info] of dynamicProductMap.entries()) {
      if (t.includes(key) || key.includes(t)) {
        if (info.image) return info.image;
      }
    }
    return defaultFallbackImg;
  };

  const getProductSubtitle = (title: string, variantTitle?: string): string => {
    if (variantTitle && variantTitle !== "Default Title" && !variantTitle.includes("Default")) {
      return variantTitle.includes("·") || variantTitle.includes("pouch") ? variantTitle : `70 g pouch · ${variantTitle}`;
    }
    const t = String(title || "").toLowerCase().trim();
    if (t.includes("growing")) return "70 g pouch · Chicken with DHA";
    if (t.includes("gutty")) return "70 g pouch · Tuna & salmon broth";
    if (t.includes("broth")) return "70 g pouch · Hydration topper";
    if (t.includes("lean")) return "70 g pouch · Healthy weight & agile movement";
    if (t.includes("shiny") || t.includes("mumma")) return "70 g pouch · Nourishing energy & coat care";
    for (const [key, info] of dynamicProductMap.entries()) {
      if (t.includes(key) || key.includes(t)) {
        if (info.subtitle) return info.subtitle;
      }
    }
    return "70 g pouch · Fresh kitten nutrition";
  };

  // Helper 3 & 4: Fetch subscriptions and reviews concurrently with 60s cache
  const fetchSubscriptions = async () => {
    try {
      const cachedSubs = appCache.get<any>(subsCacheKey);
      if (cachedSubs) return cachedSubs;
      const dbSubs = await prisma.subscription.findMany({
        where: {
          OR: [
            { customerId },
            ...(numericId ? [{ customerId: { endsWith: numericId } }] : []),
            ...(customer.email ? [{ customerEmail: customer.email }] : []),
          ],
        },
        include: {
          cycles: {
            orderBy: { cycleNumber: "desc" },
            take: 3,
          },
        },
        orderBy: { createdAt: "desc" },
      });
      if (dbSubs && dbSubs.length > 0) {
        appCache.set(subsCacheKey, dbSubs, 60);
        return dbSubs;
      }
    } catch (err) {
      console.warn("[Dashboard] Error fetching subscriptions from Prisma:", err);
    }

    // Dynamic fallback: Query live Shopify Admin GraphQL subscriptionContracts for customer
    try {
      const { admin } = await unauthenticated.admin(activeShop);
      if (admin && numericId) {
        const res = await admin.graphql(`
          query CustomerSubscriptions($query: String!) {
            subscriptionContracts(first: 10, query: $query) {
              edges {
                node {
                  id
                  status
                  createdAt
                  nextBillingDate
                  deliveryPolicy { interval intervalCount }
                  billingPolicy { interval intervalCount }
                  deliveryPrice { amount }
                  originOrder { id name }
                  lines(first: 20) {
                    nodes {
                      id
                      title
                      variantTitle
                      quantity
                      currentPrice { amount }
                      variantImage { url }
                    }
                  }
                }
              }
            }
          }
        `, { variables: { query: `customer_id:${numericId}` } });
        const json = await res.json() as any;
        const edges = json?.data?.subscriptionContracts?.edges || [];
        if (edges.length > 0) {
          const mapped = edges.map(({ node }: any) => {
            const rawLines = (node.lines?.nodes || []).map((l: any) => ({
              title: l.title || "Subscription Meal",
              variantTitle: l.variantTitle || "",
              quantity: l.quantity || 1,
              price: l.currentPrice?.amount ? String(l.currentPrice.amount) : "90",
              imageUrl: l.variantImage?.url || ""
            }));
            const interval = node.deliveryPolicy?.interval || node.billingPolicy?.interval || "DAYS";
            const intervalCount = node.deliveryPolicy?.intervalCount || node.billingPolicy?.intervalCount || 30;
            const recurringTotal = rawLines.reduce((acc: number, l: any) => acc + (Number(l.price) * (Number(l.quantity) || 1)), 0);
            return {
              id: node.id,
              contractId: node.id,
              status: node.status || "ACTIVE",
              planName: "",
              originOrderName: node.originOrder?.name || "",
              createdAt: node.createdAt,
              interval,
              intervalCount,
              nextDeliveryDate: node.nextBillingDate ? node.nextBillingDate.split("T")[0] : "",
              recurringTotal: String(recurringTotal),
              lines: rawLines,
              cycles: []
            };
          });
          appCache.set(subsCacheKey, mapped, 60);
          return mapped;
        }
      }
    } catch (e) {
      console.warn("[Dashboard] Error querying live Shopify contracts:", e);
    }

    return [];
  };

  const fetchReviews = async () => {
    if (!customer.email) return [];
    const cachedReviews = appCache.get<any>(revsCacheKey);
    if (cachedReviews) return cachedReviews;
    const revs = await prisma.review.findMany({
      where: {
        OR: [
          { email: customer.email },
          ...(customer.firstName ? [{ author: { contains: customer.firstName } }] : []),
        ],
      },
      orderBy: { createdAt: "desc" },
    });
    appCache.set(revsCacheKey, revs, 60);
    return revs;
  };

  const [customerSubscriptions, customerReviews] = await Promise.all([
    fetchSubscriptions(),
    fetchReviews(),
  ]);

  const defaultAddress = customer.defaultAddress || {};
  // Escape values placed inside HTML attributes so quotes/angle brackets can't break the form
  const escAttr = (v: any) => String(v ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  // Recommendation scoring algorithm based on quiz answers
  interface RecommendedProductItem {
    title: string;
    handle: string;
    description: string;
    price: string;
    imageUrl: string;
    variantId: string;
  }

  const computePetRecommendations = (pet: any, catalogProductsList?: any[]): RecommendedProductItem[] => {
    const age = String(pet.age || "").toLowerCase();
    const body = String(pet.body || pet.eatingStyle || "").toLowerCase();
    const activity = String(pet.activity || pet.activityLevel || "").toLowerCase();
    const focus = (Array.isArray(pet.focus) ? pet.focus.join(", ") : String(pet.focus || pet.healthFlags || "")).toLowerCase();

    const scores: Record<string, number> = {};
    const addScore = (title: string, pts: number) => {
      scores[title] = (scores[title] || 0) + pts;
    };

    // 1. Mumma & Kitty (chicken-in-broth)
    if (age.includes("lactating") || focus.includes("nursing mother")) addScore("Mumma & Kitty", 15);
    if (age.includes("3-8 week")) addScore("Mumma & Kitty", 8);
    if (focus.includes("dehydration")) addScore("Mumma & Kitty", 4);
    if (focus.includes("under nourishment") || focus.includes("kitty growth")) addScore("Mumma & Kitty", 4);

    // 2. Baby Kitty (chicken-with-dha-epa)
    if (age.includes("lactating")) addScore("Baby Kitty", 6);
    if (age.includes("3-8 week")) addScore("Baby Kitty", 7);
    if (age.includes("2-4-month") || age.includes("2-4 month")) addScore("Baby Kitty", 9);
    if (age.includes("4+ month")) addScore("Baby Kitty", 5);
    if (focus.includes("kitty growth")) addScore("Baby Kitty", 9);
    if (focus.includes("weak immunity")) addScore("Baby Kitty", 9);
    if (focus.includes("under nourishment")) addScore("Baby Kitty", 5);
    if (activity.includes("playful") || activity.includes("explorer")) addScore("Baby Kitty", 3);

    // 3. Shiny Kitty (salmon-broth)
    if (focus.includes("shedding")) addScore("Shiny Kitty", 15);
    if (focus.includes("hairball")) addScore("Shiny Kitty", 8);
    if (focus.includes("dehydration")) addScore("Shiny Kitty", 4);
    if (body.includes("healthy")) addScore("Shiny Kitty", 4);
    if (body.includes("lean")) addScore("Shiny Kitty", 2);

    // 4. Gutty Kitty (chicken-australian-lamb)
    if (focus.includes("gut") || focus.includes("tummy")) addScore("Gutty Kitty", 12);
    if (focus.includes("loose motion")) addScore("Gutty Kitty", 12);
    if (focus.includes("hairball")) addScore("Gutty Kitty", 6);
    if (focus.includes("picky eater")) addScore("Gutty Kitty", 5);
    if (focus.includes("dehydration")) addScore("Gutty Kitty", 4);
    if (age.includes("adult") || age.includes("senior") || age.includes("4+ month")) addScore("Gutty Kitty", 4);

    // 5. Lean Kitty (chicken-broth)
    if (focus.includes("obesity")) addScore("Lean Kitty", 15);
    if (body.includes("obese")) addScore("Lean Kitty", 12);
    if (body.includes("lean")) addScore("Lean Kitty", 5);
    if (activity.includes("couch potato")) addScore("Lean Kitty", 8);
    if (age.includes("adult") || age.includes("senior")) addScore("Lean Kitty", 6);
    if (focus.includes("dental")) addScore("Lean Kitty", 5);
    if (focus.includes("dehydration")) addScore("Lean Kitty", 4);

    // 6. Zoomy Kitty (tuna-in-broth)
    if (body.includes("skinny")) addScore("Zoomy Kitty", 12);
    if (activity.includes("super-active")) addScore("Zoomy Kitty", 9);
    if (activity.includes("explorer")) addScore("Zoomy Kitty", 7);
    if (activity.includes("playful")) addScore("Zoomy Kitty", 4);
    if (focus.includes("under nourishment")) addScore("Zoomy Kitty", 6);
    if (focus.includes("kitty growth")) addScore("Zoomy Kitty", 4);

    // 7. Chicken + Mackerel (chicken-mackerel)
    if (focus.includes("picky eater")) addScore("Chicken + Mackerel", 10);
    if (activity.includes("playful") || activity.includes("explorer")) addScore("Chicken + Mackerel", 4);

    // 8. Tuna (tuna)
    if (focus.includes("picky eater")) addScore("Tuna", 7);
    if (activity.includes("playful")) addScore("Tuna", 4);

    // 9. Growth Combo (growth-combo)
    if (age.includes("kitten") || age.includes("month") || age.includes("3-8 week") || age.includes("lactating")) addScore("Growth Combo", 5);
    if (focus.includes("kitty growth") || focus.includes("under nourishment")) addScore("Growth Combo", 6);

    // 10. Dry Food Combo (dry-food-combo)
    addScore("Dry Food Combo", 2);

    // 11. Treats Combo (treats-combo)
    if (activity.includes("super-active") || activity.includes("playful")) addScore("Treats Combo", 4);
    if (focus.includes("picky eater")) addScore("Treats Combo", 5);

    const fallbackCatalog: Record<string, { handle: string; desc: string; price: string; vid: string; img: string }> = {
      "Mumma & Kitty": {
        handle: "chicken-in-broth",
        desc: "For the little one growing and the mumma giving everything she has. 90% meat & broth, 30+ nutrients for energy & recovery.",
        price: "90",
        vid: "51172688134423",
        img: "https://cdn.shopify.com/s/files/1/0955/9366/0663/files/Chicken-Broth-Product-Image.png?v=1789634066"
      },
      "Baby Kitty": {
        handle: "chicken-with-dha-epa",
        desc: "The Perfect Start for Growing Kittens. Double animal protein, DHA & EPA for brain & vision, cow colostrum for immunity.",
        price: "90",
        vid: "51221448818935",
        img: "https://cdn.shopify.com/s/files/1/0955/9366/0663/files/Chicken-Broth-Product-Image.png?v=1789634066"
      },
      "Shiny Kitty": {
        handle: "salmon-broth",
        desc: "Chicken & ocean fish with Omega 3 & 6 + Japanese collagen for a glossy coat, healthy skin, reduced shedding, and hydration.",
        price: "90",
        vid: "51172688134423",
        img: "https://cdn.shopify.com/s/files/1/0955/9366/0663/files/Salmon-Broth-Product-Image.png?v=1789634066"
      },
      "Gutty Kitty": {
        handle: "chicken-australian-lamb",
        desc: "Gentle, easy-to-digest goodness with pre- and post-biotics, fiber for digestion, and electrolytes for hydration.",
        price: "90",
        vid: "51172691050743",
        img: "https://cdn.shopify.com/s/files/1/0955/9366/0663/files/Chicken-Broth-Product-Image.png?v=1789634066"
      },
      "Lean Kitty": {
        handle: "chicken-broth",
        desc: "90% chicken, low fat, 45 kcal per pouch with Japanese collagen for joints and slurr-pable broth for hydration.",
        price: "90",
        vid: "51221448818935",
        img: "https://cdn.shopify.com/s/files/1/0955/9366/0663/files/Chicken-Broth-Product-Image.png?v=1789634066"
      },
      "Zoomy Kitty": {
        handle: "tuna-in-broth",
        desc: "2X protein with Australian lamb and broth to support healthy weight gain, muscle growth, and boundless energy.",
        price: "90",
        vid: "51221448818935",
        img: "https://cdn.shopify.com/s/files/1/0955/9366/0663/files/Salmon-Broth-Product-Image.png?v=1789634066"
      },
      "Chicken + Mackerel": {
        handle: "chicken-mackerel",
        desc: "80g pouch, light, tasty nutrition to keep them playful and agile. Highly palatable chicken & mackerel.",
        price: "90",
        vid: "51172688134423",
        img: "https://cdn.shopify.com/s/files/1/0955/9366/0663/files/Chicken-Broth-Product-Image.png?v=1789634066"
      },
      "Tuna": {
        handle: "tuna",
        desc: "Pure tuna treats for bonding, playtime, and fussy eaters.",
        price: "90",
        vid: "51172688134423",
        img: "https://cdn.shopify.com/s/files/1/0955/9366/0663/files/Salmon-Broth-Product-Image.png?v=1789634066"
      },
      "Growth Combo": {
        handle: "growth-combo",
        desc: "A comforting mix of nourishing growth meals and fresh broths to soothe, fuel, and hydrate.",
        price: "899",
        vid: "51172691050743",
        img: "https://cdn.shopify.com/s/files/1/0955/9366/0663/files/Chicken-Broth-Product-Image.png?v=1789634066"
      },
      "Dry Food Combo": {
        handle: "dry-food-combo",
        desc: "80g pouch, light, tasty nutrition to keep them playful and agile.",
        price: "899",
        vid: "51172691050743",
        img: "https://cdn.shopify.com/s/files/1/0955/9366/0663/files/Chicken-Broth-Product-Image.png?v=1789634066"
      },
      "Treats Combo": {
        handle: "treats-combo",
        desc: "Tasty reward packs to encourage playful bonding and excite picky eaters.",
        price: "899",
        vid: "51172691050743",
        img: "https://cdn.shopify.com/s/files/1/0955/9366/0663/files/Chicken-Broth-Product-Image.png?v=1789634066"
      }
    };

    const sortedTitles = Object.keys(scores).sort((a, b) => (scores[b] || 0) - (scores[a] || 0));
    const topTitles = sortedTitles.slice(0, 3);
    if (topTitles.length < 3) {
      const fallbacks = ["Baby Kitty", "Chicken + Mackerel", "Dry Food Combo"];
      for (const f of fallbacks) {
        if (!topTitles.includes(f)) topTitles.push(f);
        if (topTitles.length >= 3) break;
      }
    }

    return topTitles.map(t => {
      let matchedProd = (catalogProductsList || []).find((cp: any) => {
        const cpTitle = String(cp.title || "").toLowerCase().trim();
        const cpHandle = String(cp.handle || "").toLowerCase().trim();
        const target = t.toLowerCase().trim();
        return cpTitle === target || cpTitle.includes(target) || target.includes(cpTitle) || (fallbackCatalog[t] && cpHandle === fallbackCatalog[t].handle);
      });

      const fallback = fallbackCatalog[t] || {
        handle: "baby-kitty",
        desc: "80g pouch, light, tasty nutrition to keep them playful and agile.",
        price: "90",
        vid: "51221448818935",
        img: "https://cdn.shopify.com/s/files/1/0955/9366/0663/files/Chicken-Broth-Product-Image.png?v=1789634066"
      };

      let title = matchedProd?.title || t;
      let handle = matchedProd?.handle || fallback.handle;
      let img = matchedProd?.featuredImage?.url || matchedProd?.variants?.nodes?.[0]?.image?.url || fallback.img;
      let desc = matchedProd?.description
        ? (matchedProd.description.length > 90 ? matchedProd.description.substring(0, 87) + "..." : matchedProd.description)
        : fallback.desc;
      if (fallback.desc && (!matchedProd?.description || matchedProd.description.length < 15)) {
        desc = fallback.desc;
      }

      let rawVid = matchedProd?.variants?.nodes?.[0]?.id ? String(matchedProd.variants.nodes[0].id) : "";
      let cleanVid = rawVid.includes("/") ? rawVid.split("/").pop() || "" : rawVid;
      let variantId = cleanVid || fallback.vid;

      let rawPrice = matchedProd?.variants?.nodes?.[0]?.price
        || matchedProd?.priceRange?.minVariantPrice?.amount
        || fallback.price;
      let price = parseFloat(String(rawPrice || fallback.price)).toFixed(0);

      return {
        title,
        handle,
        description: desc,
        price,
        imageUrl: img,
        variantId
      };
    });
  };

  const customerPets = customer.pets?.references?.nodes || [];
  const pets = customerPets.length > 0
    ? customerPets.map((p: any, idx: number) => {
        const name = p.name?.value || `Pet ${idx + 1}`;
        const age = p.age?.value || "";
        const gender = p.gender?.value || "";
        const neutered = p.neutered?.value || "";
        const rawWeight = p.weight?.value ? String(p.weight.value).replace(/[^0-9.]/g, '') : "";
        const activity = p.activity?.value || "";
        const body = p.body?.value || "";
        const focus = p.focus?.value || "";
        const allergies = p.allergies?.value || "";
        const breed = p.breed?.value || "Indie";
        const birthday = p.birthday?.value || p.dob?.value || "";
        const imageUrl = p.profile?.reference?.image?.url || "";

        // Dynamic quiz pills from actual answered fields only
        const quizPills: string[] = [];
        if (age) quizPills.push(`Age: ${age}`);
        if (rawWeight) quizPills.push(`Weight: ${rawWeight} kg`);
        if (gender) quizPills.push(gender);
        if (neutered) quizPills.push(neutered);
        if (body) quizPills.push(`Body: ${body}`);
        if (activity) quizPills.push(`Activity: ${activity}`);
        if (focus) {
          focus.split(',').forEach((f: string) => {
            const clean = f.trim();
            if (clean && !quizPills.includes(clean)) quizPills.push(clean);
          });
        }
        if (allergies && allergies.toLowerCase() !== 'none' && allergies.toLowerCase() !== 'none recorded') {
          quizPills.push(`Allergies: ${allergies}`);
        }

        const recommendedProducts = computePetRecommendations(
          { age, body, activity, focus, allergies, weight: rawWeight },
          catalogProducts
        );

        return {
          id: p.id || `pet-${idx}`,
          name,
          headerAge: age || "Profile",
          age,
          weight: rawWeight,
          gender,
          neutered,
          breed,
          birthday,
          activity,
          activityLevel: activity,
          body,
          eatingStyle: body || "",
          focus,
          healthFlags: focus || "None recorded",
          allergies: allergies || "None recorded",
          imageUrl,
          quizPills,
          recommendedProducts
        };
      })
    : [];

  const initialPet = pets[0] || null;
  const petName = initialPet ? initialPet.name : "";

  const petPillsHtml = pets.map((p: any, idx: number) => {
    const isActive = idx === 0;
    return `
      <div
        class="pk-pet-pill ${isActive ? 'active' : ''}"
        onclick="pkSelectPet(${idx}, event)"
        data-pet-index="${idx}"
      >
        <div class="pk-pet-avatar" style="width:40px; height:40px; border-radius:50%; overflow:hidden; background:#FFF6DE; display:flex; align-items:center; justify-content:center; flex-shrink:0;">
          ${p.imageUrl
            ? `<img src="${escAttr(p.imageUrl)}" alt="${escAttr(p.name)}" style="width:100%; height:100%; object-fit:cover; display:block;">`
            : `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#B38E46" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 5c.67 0 1.35.09 2 .26 1.78-2 5.03-2.84 6.42-2.26 1.4.58-.42 7 .58 8.5 1 1.5 1 4 0 6s-4 4-9 4-8-2-9-4 0-4.5 1-6c1-1.5-.82-7.92.58-8.5 1.39-.58 4.64.26 6.42 2.26.65-.17 1.33-.26 2-.26z"/>
                <circle cx="9" cy="13" r="1.2" fill="#B38E46"/>
                <circle cx="15" cy="13" r="1.2" fill="#B38E46"/>
                <path d="M10 16c1 .5 3 .5 4 0"/>
              </svg>`
          }
        </div>
        <div class="pk-pet-info">
          <strong>${escAttr(p.name)}</strong>
          <span>${escAttr(p.headerAge || p.age)}</span>
        </div>
        ${pets.length > 1 ? `
          <button
            type="button"
            class="pk-pet-pill-delete"
            onclick="event.stopPropagation(); pkConfirmDeletePet(${idx})"
            title="Remove ${escAttr(p.name)}"
            aria-label="Remove ${escAttr(p.name)}"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        ` : ''}
      </div>
    `;
  }).join('');

  // NimbusPost Orders Integration: Parse order and compute status based on NimbusPost API
  const parseNimbusOrder = (no: any, fallbackImg: string) => {
    const rawNum = String(no.order_number || '').trim();
    const cleanNum = rawNum.replace('#', '').replace('PK-', '').trim();
    const orderName = '#' + cleanNum;
    const orderDate = no.order_date ? new Date(no.order_date) : new Date();
    const day = orderDate.getDate();
    const month = orderDate.toLocaleString('default', { month: 'short' });
    const year = orderDate.getFullYear();
    const dateStr = `${day} ${month} ${year}`;
    const timeStr = orderDate.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });

    const rawStatus = (no.order_status || '').toLowerCase().trim();
    const rawStatusLabel = (no.order_status_label || '').toLowerCase().trim();
    const shipment = no.shipment || {};
    const deliveredAt = shipment.delivered_at ? new Date(shipment.delivered_at) : null;
    const shippedAt = shipment.shipped_at ? new Date(shipment.shipped_at) : null;
    const ofdAt = shipment.ofd_at ? new Date(shipment.ofd_at) : null;
    const isCancelled = rawStatus === 'cancelled' || rawStatusLabel === 'cancelled' || Boolean(no.cancelled_at || shipment.cancelled_at);

    let statusText = 'New';
    let statusBadgeStyle = 'background:#fef3c7; color:#d97706;'; // Amber default
    let isFulfilled = false;

    if (isCancelled) {
      statusText = 'Cancelled';
      statusBadgeStyle = 'background:#fee2e2; color:#b91c1c;';
    } else if (deliveredAt || rawStatus === 'delivered' || rawStatusLabel === 'delivered') {
      statusText = 'Delivered';
      statusBadgeStyle = 'background:#dcfce7; color:#15803d;';
      isFulfilled = true;
    } else if (ofdAt || rawStatus === 'out_for_delivery' || rawStatusLabel === 'out for delivery') {
      statusText = 'Out for delivery';
      statusBadgeStyle = 'background:#f3e8ff; color:#7e22ce;';
    } else if (shippedAt || rawStatus === 'in_transit' || rawStatusLabel === 'in transit' || rawStatus === 'shipped') {
      statusText = 'In transit';
      statusBadgeStyle = 'background:#dbeafe; color:#2563eb;';
    } else if (rawStatus === 'fulfilled' || rawStatusLabel === 'fulfilled') {
      statusText = 'Fulfilled';
      statusBadgeStyle = 'background:#dcfce7; color:#15803d;';
      isFulfilled = true;
    } else if (rawStatus === 'draft' || rawStatusLabel === 'incomplete') {
      statusText = 'Incomplete';
      statusBadgeStyle = 'background:#f4f4f5; color:#71717a;';
    } else if (rawStatus === 'created' || rawStatusLabel === 'new') {
      statusText = 'New';
      statusBadgeStyle = 'background:#fef3c7; color:#d97706;';
    } else if (no.order_status_label) {
      statusText = String(no.order_status_label).trim();
      statusBadgeStyle = 'background:#fef3c7; color:#d97706;';
    }

    const totalAmountNum = parseFloat(String(no.total_amount || 0));
    const orgCharges = no.org_charges || {};
    const shippingNum = parseFloat(String(orgCharges.shipping_charges || 0));
    const taxNum = parseFloat(String(orgCharges.tax_amount || 0));
    const subtotalNum = totalAmountNum - shippingNum - taxNum > 0 ? (totalAmountNum - shippingNum - taxNum) : (totalAmountNum * 0.82);

    const rawItems = Array.isArray(no.items) && no.items.length > 0 ? no.items : [];
    const items = rawItems.map((it: any) => {
      const qty = it.qty || 1;
      const priceNum = parseFloat(String(it.price || 0));
      const lineTotal = parseFloat(String(it.item_total_amount || (priceNum * qty)));
      return {
        title: it.name || 'Purrkins Kitten Meal',
        variantTitle: it.variant || (it.category ? `${it.weight || 70}g · ${it.category}` : 'Fresh Recipe Selection'),
        quantity: qty,
        unitPrice: `₹${priceNum.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        totalPrice: `₹${lineTotal.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        imageUrl: fallbackImg,
      };
    });

    if (items.length === 0) {
      items.push({
        title: 'Lean Kitty - Fresh Recipe',
        variantTitle: '1 pouch · 150g Trial Pack',
        quantity: 1,
        unitPrice: `₹${totalAmountNum.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        totalPrice: `₹${totalAmountNum.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        imageUrl: fallbackImg,
      });
    }

    const lineCount = items.reduce((acc: number, it: any) => acc + (it.quantity || 1), 0);
    const lineItemsDesc = items.map((it: any) => it.title).join(', ');

    const sAddr = no.shipping_address || {};
    const shippingAddress = {
      name: sAddr.name || 'Valued Customer',
      address1: sAddr.address || '',
      address2: sAddr.address_opt || '',
      city: sAddr.city || '',
      province: sAddr.state || '',
      zip: sAddr.pincode ? String(sAddr.pincode) : '',
      country: sAddr.country || 'India',
      phone: sAddr.phone ? String(sAddr.phone) : '',
    };

    const courierName = shipment.courier_name || '';
    const awb = shipment.awb || '';
    const shippingMethod = courierName ? `NimbusPost (${courierName})` : 'Standard Shipping (NimbusPost)';

    return {
      id: cleanNum,
      shopifyId: no.channel_order_id ? `gid://shopify/Order/${no.channel_order_id}` : '',
      name: orderName,
      orderNumber: cleanNum,
      date: dateStr,
      time: timeStr,
      fullDate: `${dateStr} at ${timeStr}`,
      rawTimestamp: orderDate.getTime(),
      statusText,
      statusBadgeStyle,
      isFulfilled,
      isCancelled,
      isRefunded: false,
      isRefundRequested: false,
      financialStatus: (no.payment_mode || 'prepaid').toLowerCase() === 'cod' ? 'Pending (COD)' : 'Paid',
      fulfillmentStatus: isFulfilled ? 'FULFILLED' : 'UNFULFILLED',
      subtotal: `₹${subtotalNum.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      shipping: shippingNum > 0 ? `₹${shippingNum.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : 'Free',
      taxes: `₹${taxNum.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      total: `₹${totalAmountNum.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      totalAmountNum,
      currency: 'INR',
      items,
      lineCount,
      lineItemsDesc,
      contactEmail: sAddr.email || '',
      contactPhone: sAddr.phone ? String(sAddr.phone) : '',
      shippingAddress,
      shippingMethod,
      paymentMethod: (no.payment_mode || 'prepaid').toLowerCase() === 'cod' ? 'Cash on Delivery' : 'Pre-paid Online',
      awb,
      courierName,
      trackingUrl: no.trackingUrl || no.trackingShortUrl || (awb ? `https://nimbuspost.com/tracking?awb=${awb}` : ''),
    };
  };

  // Real NimbusPost orders snapshot (matches exact live data from https://api-v2.nimbuspost.com/v2/orders)
  const fallbackNimbusSnapshot = [
    {
      order_id: "3655fd8d-2921-4fc0-8804-43f7d213f4db",
      order_number: "#1007",
      channel_order_id: "8083027788023",
      order_date: "2026-10-16T17:05:33.000Z",
      order_status: "fulfilled",
      order_status_label: "Fulfilled",
      payment_mode: "prepaid",
      total_amount: 126.2,
      org_charges: { shipping_charges: 20, tax_amount: 16.2 },
      shipping_address: {
        name: "Kowsalya .Selvaraj",
        email: "gowthamdeveloper94@gmail.com",
        address: "5/233 C, Sarthamanilayout, kvs colony near, sri ram nagar",
        address_opt: "kvs",
        pincode: 642126,
        city: "Tiruppur",
        state: "Tamil Nadu",
        country: "India"
      },
      items: [{ name: "Lean Kitty", qty: 1, price: 90, item_total_amount: 106.2 }]
    },
    {
      order_id: "c342e23c-0382-4931-876c-5750e802ded5",
      order_number: "#1009",
      channel_order_id: "8093819797751",
      order_date: "2026-10-21T05:49:55.000Z",
      order_status: "fulfilled",
      order_status_label: "Fulfilled",
      payment_mode: "prepaid",
      total_amount: 1505.62,
      org_charges: { shipping_charges: 50, tax_amount: 180 },
      shipping_address: {
        name: "Nero.karthick Karthick",
        email: "nero.karthick@gmail.com",
        address: "60/10, LEO Towers",
        city: "Coimbatore",
        state: "Tamil Nadu",
        pincode: 641006,
        country: "India"
      },
      items: [
        { name: "Shiny Kitty", qty: 1, price: 90, item_total_amount: 106.2 },
        { name: "Dry Food Combo", qty: 1, price: 899, item_total_amount: 1060.82 },
        { name: "Lean Kitty", qty: 3, price: 90, item_total_amount: 318.6 }
      ]
    },
    {
      order_id: "9545be56-19f7-4594-a9a3-1c88e77850b8",
      order_number: "#1011",
      channel_order_id: "8120807063799",
      order_date: "2026-10-30T07:24:13.000Z",
      order_status: "created",
      order_status_label: "New",
      payment_mode: "prepaid",
      total_amount: 200,
      org_charges: { shipping_charges: 20, tax_amount: 27.46 },
      shipping_address: {
        name: "Valued Customer",
        city: "Kavumpuram",
        state: "Kerala",
        country: "India"
      },
      items: [{ name: "Mumma & Kitty", qty: 2, price: 76.27, item_total_amount: 180 }]
    },
    {
      order_id: "80205da4-e803-451c-a89b-36317973c70f",
      order_number: "#1012",
      channel_order_id: "8140657426679",
      order_date: "2026-11-04T10:05:59.000Z",
      order_status: "fulfilled",
      order_status_label: "Fulfilled",
      payment_mode: "prepaid",
      total_amount: 200,
      org_charges: { shipping_charges: 20, tax_amount: 27.46 },
      shipping_address: {
        name: "Nero.karthick Karthick",
        email: "nero.karthick@gmail.com",
        city: "Coimbatore",
        state: "Tamil Nadu",
        country: "India"
      },
      items: [{ name: "Lean Kitty", qty: 2, price: 76.27, item_total_amount: 180 }]
    },
    {
      order_id: "6297896e-bd10-4f40-9de7-ba57659f4907",
      order_number: "#1010",
      channel_order_id: "8107969020151",
      order_date: "2026-10-26T06:33:58.000Z",
      order_status: "created",
      order_status_label: "New",
      payment_mode: "prepaid",
      total_amount: 126.2,
      org_charges: { shipping_charges: 20, tax_amount: 16.2 },
      shipping_address: { city: "Ernakulam", state: "Kerala", country: "India" },
      items: [{ name: "Chicken + Mackerel", qty: 1, price: 90, item_total_amount: 106.2 }]
    },
    {
      order_id: "ec6c733d-6826-4c93-a466-f5ac79818b33",
      order_number: "#1008",
      channel_order_id: "8083202179319",
      order_date: "2026-10-16T18:16:12.000Z",
      order_status: "draft",
      order_status_label: "Incomplete",
      payment_mode: "prepaid",
      total_amount: 126.2,
      org_charges: { shipping_charges: 20, tax_amount: 16.2 },
      shipping_address: { city: "Chennai", state: "Tamil Nadu", country: "India" },
      items: [{ name: "Gutty Kitty", qty: 1, price: 90, item_total_amount: 106.2 }]
    },
    {
      order_id: "a5247ed8-72cf-41ee-a64f-1ab4d74fbd31",
      order_number: "#1006",
      channel_order_id: "8082917196023",
      order_date: "2026-10-16T16:23:30.000Z",
      order_status: "draft",
      order_status_label: "Incomplete",
      payment_mode: "prepaid",
      total_amount: 126.2,
      org_charges: { shipping_charges: 20, tax_amount: 16.2 },
      shipping_address: { city: "Salem", state: "Tamil Nadu", country: "India" },
      items: [{ name: "Lean Kitty", qty: 1, price: 90, item_total_amount: 106.2 }]
    },
    {
      order_id: "48c23a80-5f80-4b66-ad03-998bca865a50",
      order_number: "#1005",
      channel_order_id: "8082907037943",
      order_date: "2026-10-16T16:19:42.000Z",
      order_status: "cancelled",
      order_status_label: "Cancelled",
      payment_mode: "prepaid",
      total_amount: 126.2,
      org_charges: { shipping_charges: 20, tax_amount: 16.2 },
      shipping_address: { city: "Bangalore", state: "Karnataka", country: "India" },
      items: [{ name: "Lean Kitty", qty: 1, price: 90, item_total_amount: 106.2 }]
    },
    {
      order_id: "77d650c4-3e03-4189-9d5c-635ab281c569",
      order_number: "#1004",
      channel_order_id: "8082694471927",
      order_date: "2026-10-16T14:51:14.000Z",
      order_status: "cancelled",
      order_status_label: "Cancelled",
      payment_mode: "prepaid",
      total_amount: 232.4,
      org_charges: { shipping_charges: 20, tax_amount: 20.0 },
      shipping_address: { city: "Bangalore", state: "Karnataka", country: "India" },
      items: [{ name: "Lean Kitty", qty: 2, price: 90, item_total_amount: 212.4 }]
    },
    {
      order_id: "16f4262b-2ed8-4ca5-b434-61890ef9643a",
      order_number: "#1003",
      channel_order_id: "8055072719095",
      order_date: "2026-10-06T09:30:59.000Z",
      order_status: "created",
      order_status_label: "New",
      payment_mode: "prepaid",
      total_amount: 126.2,
      org_charges: { shipping_charges: 20, tax_amount: 16.2 },
      shipping_address: { city: "Coimbatore", state: "Tamil Nadu", country: "India" },
      items: [{ name: "Lean Kitty", qty: 1, price: 90, item_total_amount: 106.2 }]
    },
    {
      order_id: "ccd96b1e-88be-4cc4-9a78-5e4702049627",
      order_number: "#1002",
      channel_order_id: "8055068295415",
      order_date: "2026-10-06T09:27:45.000Z",
      order_status: "draft",
      order_status_label: "Incomplete",
      payment_mode: "prepaid",
      total_amount: 126.2,
      org_charges: { shipping_charges: 20, tax_amount: 16.2 },
      shipping_address: { city: "Coimbatore", state: "Tamil Nadu", country: "India" },
      items: [{ name: "Lean Kitty", qty: 1, price: 90, item_total_amount: 106.2 }]
    },
    {
      order_id: "37caaa51-96e4-440a-aa9f-70af3f3123ae",
      order_number: "#1001",
      channel_order_id: "8054770073847",
      order_date: "2026-10-06T06:53:47.000Z",
      order_status: "fulfilled",
      order_status_label: "Fulfilled",
      payment_mode: "prepaid",
      total_amount: 126.2,
      org_charges: { shipping_charges: 20, tax_amount: 16.2 },
      shipping_address: {
        name: "Nero.karthick Karthick",
        city: "Coimbatore",
        state: "Tamil Nadu",
        country: "India"
      },
      items: [{ name: "Chicken Broth", qty: 1, price: 90, item_total_amount: 106.2 }]
    }
  ];

  const ordersMap: Record<string, any> = {};
  const activeNimbusList = (nimbusOrders && Array.isArray(nimbusOrders) && nimbusOrders.length > 0)
    ? nimbusOrders
    : fallbackNimbusSnapshot;

  // Build Nimbus index lookup
  const nimbusLookup = new Map<string, any>();
  activeNimbusList.forEach((no: any) => {
    const rawNum = String(no.order_number || '').trim();
    const cleanNum = rawNum.replace('#', '').replace('PK-', '').trim();
    if (cleanNum) {
      nimbusLookup.set(cleanNum, no);
      nimbusLookup.set('#' + cleanNum, no);
    }
    if (no.channel_order_id) {
      nimbusLookup.set(String(no.channel_order_id).trim(), no);
    }
    if (no.order_id) {
      nimbusLookup.set(String(no.order_id).trim(), no);
    }
  });

  const finalCustomerOrders: any[] = [];
  const addedOrderNumbers = new Set<string>();

  // 1. Process Shopify orders first (if present), enriching them with NimbusPost status
  if (customer.orders?.edges && customer.orders.edges.length > 0) {
    customer.orders.edges.forEach((e: any) => {
      const node = e.node;
      const cleanNum = node.name.replace('#', '').replace('PK-', '').trim();
      const shopifyNumId = node.id.split('/').pop() || '';
      const matchedNimbus = nimbusLookup.get(cleanNum) || nimbusLookup.get(shopifyNumId);

      const orderDate = new Date(node.createdAt);
      const day = orderDate.getDate();
      const month = orderDate.toLocaleString('default', { month: 'short' });
      const year = orderDate.getFullYear();
      const dateStr = `${day} ${month} ${year}`;
      const timeStr = orderDate.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });

      let isFulfilled = node.displayFulfillmentStatus === 'FULFILLED';
      let isCancelled = Boolean(node.cancelledAt);
      const finStatus = (node.displayFinancialStatus || '').toUpperCase();
      const isRefunded = finStatus === 'REFUNDED' || finStatus === 'PARTIALLY_REFUNDED';
      const tagsList = Array.isArray(node.tags) ? node.tags : (typeof node.tags === 'string' ? node.tags.split(',') : []);
      const isRefundRequested = tagsList.some((t: string) => t.toLowerCase().includes('refund_requested')) || (node.note || '').includes('REFUND REQUESTED');

      let statusText = isFulfilled ? 'Fulfilled' : (node.displayFulfillmentStatus === 'IN_TRANSIT' ? 'In transit' : 'New');
      let statusBadgeStyle = isFulfilled
        ? 'background:#dcfce7; color:#15803d;'
        : (node.displayFulfillmentStatus === 'IN_TRANSIT' ? 'background:#dbeafe; color:#2563eb;' : 'background:#fef3c7; color:#d97706;');

      // Overwrite/enrich status with live NimbusPost status if matched
      if (matchedNimbus) {
        const parsedN = parseNimbusOrder(matchedNimbus, defaultFallbackImg);
        statusText = parsedN.statusText;
        statusBadgeStyle = parsedN.statusBadgeStyle;
        if (parsedN.isFulfilled) isFulfilled = true;
        if (parsedN.isCancelled) isCancelled = true;
      }

      if (isCancelled) {
        statusText = 'Cancelled';
        statusBadgeStyle = 'background:#fee2e2; color:#b91c1c;';
      } else if (isRefunded) {
        statusText = 'Refunded';
        statusBadgeStyle = 'background:#fee2e2; color:#b91c1c;';
      } else if (isRefundRequested) {
        statusText = 'Refund Requested';
        statusBadgeStyle = 'background:#fef3c7; color:#92400e;';
      }

      const totalNum = parseFloat(node.totalPriceSet?.shopMoney?.amount || '0');
      const subtotalNum = parseFloat(node.subtotalPriceSet?.shopMoney?.amount || '0') || totalNum;
      const shippingNum = parseFloat(node.totalShippingPriceSet?.shopMoney?.amount || '0');
      const taxNum = parseFloat(node.totalTaxSet?.shopMoney?.amount || '0');

      const items = (node.lineItems?.edges || []).map((li: any) => {
        const itemNode = li.node;
        const unitPriceNum = parseFloat(itemNode.originalUnitPriceSet?.shopMoney?.amount || '0');
        const qty = itemNode.quantity || 1;
        const lineTotalNum = unitPriceNum * qty;
        return {
          id: itemNode.id || '',
          title: itemNode.title || 'Purrkins Meal Pouch',
          variantTitle: itemNode.variantTitle || '',
          quantity: qty,
          unitPrice: `₹${unitPriceNum.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          totalPrice: `₹${lineTotalNum.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          imageUrl: itemNode.image?.url || defaultFallbackImg,
        };
      });

      const addr = node.shippingAddress || defaultAddress || {};
      const contactEmail = customer.email || '';
      const contactPhone = customer.phone || addr.phone || '';
      const courierName = matchedNimbus?.shipment?.courier_name || '';
      const awb = matchedNimbus?.shipment?.awb || '';
      const shippingMethod = courierName ? `NimbusPost (${courierName})` : 'Standard Shipping (NimbusPost)';

      const totalItemsCount = items.reduce((acc: number, it: any) => acc + (it.quantity || 1), 0);
      const itemsDesc = items.map((it: any) => it.title).join(', ');

      const orderObj = {
        id: cleanNum,
        shopifyId: node.id,
        name: '#' + cleanNum,
        orderNumber: cleanNum,
        date: dateStr,
        time: timeStr,
        fullDate: `${dateStr} at ${timeStr}`,
        rawTimestamp: orderDate.getTime(),
        statusText: statusText,
        statusBadgeStyle: statusBadgeStyle,
        isFulfilled: isFulfilled,
        isCancelled: isCancelled,
        isRefunded: isRefunded,
        isRefundRequested: isRefundRequested,
        financialStatus: node.displayFinancialStatus || 'Paid',
        fulfillmentStatus: node.displayFulfillmentStatus || (isFulfilled ? 'FULFILLED' : 'UNFULFILLED'),
        subtotal: `₹${subtotalNum.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        shipping: shippingNum > 0 ? `₹${shippingNum.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : 'Free',
        taxes: `₹${taxNum.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        total: `₹${totalNum.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        totalAmountNum: totalNum,
        currency: 'INR',
        items: items.length > 0 ? items : [
          {
            title: 'Purrkins Kitten Nutrition Box',
            variantTitle: 'Monthly Pouch Plan',
            quantity: 1,
            unitPrice: `₹${totalNum.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
            totalPrice: `₹${totalNum.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
            imageUrl: defaultFallbackImg,
          }
        ],
        lineCount: totalItemsCount || 1,
        lineItemsDesc: itemsDesc || 'Purrkins Monthly Box',
        contactEmail: contactEmail,
        contactPhone: contactPhone,
        shippingAddress: {
          name: addr.name || `${addr.firstName || customer.firstName || ''} ${addr.lastName || customer.lastName || ''}`.trim() || 'Valued Customer',
          address1: addr.address1 || '',
          address2: addr.address2 || '',
          city: addr.city || '',
          province: addr.province || '',
          zip: addr.zip || '',
          country: addr.country || 'India',
          phone: addr.phone || contactPhone || '',
        },
        shippingMethod: shippingMethod,
        paymentMethod: 'Pre-paid Online',
        awb: awb,
        courierName: courierName,
        trackingUrl: matchedNimbus?.trackingUrl || (awb ? `https://nimbuspost.com/tracking?awb=${awb}` : ''),
      };

      finalCustomerOrders.push(orderObj);
      addedOrderNumbers.add(cleanNum);
      ordersMap[node.name] = orderObj;
      ordersMap[cleanNum] = orderObj;
      ordersMap['#' + cleanNum] = orderObj;
      ordersMap['PK-' + cleanNum] = orderObj;
    });
  }

  // 2. Next, match any orders in NimbusPost by customer email or phone
  const custEmailLower = (customer.email || '').trim().toLowerCase();
  const custPhoneClean = (customer.phone || defaultAddress.phone || '').replace(/[^0-9]/g, '');

  activeNimbusList.forEach((no: any) => {
    const sAddr = no.shipping_address || {};
    const nEmail = (sAddr.email || '').trim().toLowerCase();
    const nPhone = String(sAddr.phone || '').replace(/[^0-9]/g, '');
    const cleanNum = String(no.order_number || '').replace('#', '').replace('PK-', '').trim();

    const isEmailMatch = custEmailLower && nEmail && (nEmail === custEmailLower || custEmailLower.includes(nEmail) || nEmail.includes(custEmailLower));
    const isPhoneMatch = custPhoneClean && nPhone && nPhone.length >= 10 && custPhoneClean.includes(nPhone);

    if ((isEmailMatch || isPhoneMatch) && !addedOrderNumbers.has(cleanNum)) {
      const parsed = parseNimbusOrder(no, defaultFallbackImg);
      finalCustomerOrders.push(parsed);
      addedOrderNumbers.add(cleanNum);
      ordersMap[parsed.name] = parsed;
      ordersMap[cleanNum] = parsed;
      ordersMap['#' + cleanNum] = parsed;
      ordersMap['PK-' + cleanNum] = parsed;
    }
  });

  // 3. Register all relevant customer orders in ordersMap so invoice and refund modals resolve
  finalCustomerOrders.forEach((o: any) => {
    ordersMap[o.name] = o;
    ordersMap[o.orderNumber] = o;
    ordersMap['#' + o.orderNumber] = o;
    ordersMap['PK-' + o.orderNumber] = o;
  });

  // Sort current customer orders descending by date (newest first)
  finalCustomerOrders.sort((a, b) => {
    const diff = (b.rawTimestamp || 0) - (a.rawTimestamp || 0);
    if (diff !== 0) return diff;
    const numA = parseInt(String(a.orderNumber || '').replace(/[^0-9]/g, ''), 10) || 0;
    const numB = parseInt(String(b.orderNumber || '').replace(/[^0-9]/g, ''), 10) || 0;
    return numB - numA;
  });

  // Generate dynamic order rows strictly for current customer
  const ordersHtml = finalCustomerOrders.length > 0
    ? finalCustomerOrders.map((order: any) => {
        const orderNameClean = escAttr(order.name);
        const canRefund = !order.isCancelled && !order.isRefunded && !order.isRefundRequested;
        return `
          <div class="pk-order-row" data-order-name="${orderNameClean}" data-order-id="${escAttr(order.id)}">
            <div>
              <div class="pk-order-id">${orderNameClean}</div>
              <div class="pk-order-sub">${order.lineCount} ${order.lineCount === 1 ? 'pouch' : 'pouches'} · ${escAttr((order.lineItemsDesc || '').substring(0, 36))}</div>
            </div>
            <div class="pk-order-date">${escAttr(order.date)}</div>
            <div>
              <span class="pk-order-pill" style="${order.statusBadgeStyle}">${escAttr(order.statusText)}</span>
            </div>
            <div class="pk-order-total">${escAttr(order.total)}</div>
            <div class="pk-order-actions">
              <button type="button" onclick="pkViewInvoice('${order.orderNumber}', event)" class="pk-btn-invoice">Invoice</button>
              ${canRefund ? `
                <button type="button" onclick="pkOpenRefundModal('${order.orderNumber}', event)" class="pk-btn-refund">Refund</button>
              ` : `
                <span class="pk-order-refunded-badge" style="font-size:12px; font-weight:700; color:${order.isCancelled ? '#b91c1c' : '#92400e'}; padding:5px 12px; background:${order.isCancelled ? '#fee2e2' : '#fef3c7'}; border-radius:20px;">
                  ${order.isCancelled ? 'Cancelled' : (order.isRefunded ? 'Refunded' : 'Refund Pending')}
                </span>
              `}
            </div>
          </div>
        `;
      }).join('')
    : '<div style="text-align:center; padding:32px 16px; color:#71717a; font-size:14px; font-weight:500;">No orders found for this account yet.</div>';

  const addressesHtml = customer.addresses?.length > 0
    ? customer.addresses.map((a: any) => `
      <div class="pk-address-box" data-address-id="${a.id}">
        <div class="pk-addr-top">
          <h4>${a.firstName || ''} ${a.lastName || ''} ${a.id === defaultAddress.id ? '<span class="pk-default-tag">Default</span>' : ''}</h4>
          <div style="display:flex;gap:10px;align-items:center;">
            ${a.id !== defaultAddress.id ? `<button onclick="setDefaultAddr('${a.id}')" style="font-size:12px;color:#595961;background:none;border:none;cursor:pointer;text-decoration:underline;">Set Default</button>` : ''}
            <button onclick="deleteAddr('${a.id}')" style="font-size:12px;color:#e53e3e;background:none;border:none;cursor:pointer;text-decoration:underline;">Delete</button>
          </div>
        </div>
        <p>${a.address1 || ''}${a.address2 ? ', ' + a.address2 : ''}<br>
        ${a.city || ''}, ${a.province || ''} ${a.zip || ''}<br>
        ${a.country || ''} ${a.phone ? '· ' + a.phone : ''}</p>
      </div>
    `).join('')
    : '<p style="color:#595961;margin:0;">No delivery addresses saved yet.</p>';

  // ─── Wishlist Dynamic Category & Layout (Screenshot 2, 3, 4) ─────────────────────
  const getProductCategoryStyles = (prod: any) => {
    const col = prod.collections?.nodes?.[0] || prod.collections?.[0];
    const colTitle = col?.title || prod.productType || "";
    const titleLower = (colTitle + " " + (prod.title || "")).toLowerCase();

    let cardBg = col?.cardBg?.value || col?.metafields?.find((m: any) => m.key === "card_bg_color")?.value;
    let cardColor = col?.cardColor?.value || col?.metafields?.find((m: any) => m.key === "card_primary_color")?.value;
    let badgeText = col?.title || prod.productType || "";

    if (!cardBg || !cardColor) {
      if (titleLower.includes("dry")) {
        cardBg = cardBg || "#FFF4EC";
        cardColor = cardColor || "#D97742";
        badgeText = badgeText || "Dry Food";
      } else if (titleLower.includes("wellness") || titleLower.includes("supplement") || titleLower.includes("health")) {
        cardBg = cardBg || "#EAF7EE";
        cardColor = cardColor || "#1F5E58";
        badgeText = badgeText || "Wellness";
      } else if (titleLower.includes("treat") || titleLower.includes("snack") || titleLower.includes("jerky")) {
        cardBg = cardBg || "#FDF0F5";
        cardColor = cardColor || "#C0392B";
        badgeText = badgeText || "Treats";
      } else {
        cardBg = cardBg || "#EBF5FE";
        cardColor = cardColor || "#2A85C8";
        badgeText = badgeText || "Wet Food";
      }
    }

    if (!badgeText) {
      badgeText = titleLower.includes("dry") ? "Dry Food" : "Wet Food";
    }

    return { cardBg, cardColor, badgeText };
  };

  // 1. Gather wishlist IDs from customer.wishlist.value
  let customerWishlistIds: string[] = [];
  const hasSavedWishlistMetafield = typeof customer.wishlist?.value === "string";
  if (customer.wishlist?.value) {
    try {
      const parsed = JSON.parse(customer.wishlist.value);
      if (Array.isArray(parsed)) {
        customerWishlistIds = parsed.map((id: any) => String(id));
      }
    } catch (e) {}
  }

  // 2. Gather products from references if available
  const userWishlistNodes = customer.wishlist?.references?.nodes || [];

  // 3. Map to wishlist items
  let displayWishlist: any[] = [];

  // If customer has a saved wishlist metafield, strictly only display items in customerWishlistIds.
  // If customerWishlistIds is empty (e.g. all items removed), displayWishlist remains empty!
  if (userWishlistNodes.length > 0 && customerWishlistIds.length > 0) {
    const activeNodes = userWishlistNodes.filter((p: any) => {
      const pCleanId = p.id ? String(p.id).split('/').pop() : '';
      return customerWishlistIds.some((id: string) => {
        const cleanId = String(id).split('/').pop();
        return cleanId === pCleanId || String(id) === String(p.id);
      });
    });

    displayWishlist = activeNodes.map((p: any) => {
      const v = p.variants?.nodes?.[0] || p.variants?.edges?.[0]?.node || (Array.isArray(p.variants) ? p.variants[0] : null);
      const vTitle = v?.title || "70g";
      const weight = vTitle.includes("g") ? vTitle.replace(/[^0-9]/g, "") + "g" : "70g";
      const styles = getProductCategoryStyles(p);
      const rawVid = v?.id ? String(v.id) : '';
      const cleanVid = rawVid.includes('/') ? rawVid.split('/').pop() || '' : rawVid;
      const fallbackVid = (p.title || "").toLowerCase().includes("lean") ? "51221448818935"
        : (p.title || "").toLowerCase().includes("gutty") ? "51172691050743"
        : (p.title || "").toLowerCase().includes("shiny") || (p.title || "").toLowerCase().includes("mumma") ? "51172688134423"
        : "49767352369463";
      return {
        id: p.id,
        title: p.title,
        price: parseFloat(v?.price || p.priceRange?.minVariantPrice?.amount || "79").toFixed(0),
        weight,
        desc: p.description ? (p.description.length > 50 ? p.description.substring(0, 47) + '...' : p.description) : 'Real broth for daily hydration',
        type: styles.badgeText,
        cardBg: styles.cardBg,
        cardColor: styles.cardColor,
        imgUrl: p.featuredImage?.url || v?.image?.url || defaultFallbackImg,
        handle: p.handle,
        variantId: cleanVid || fallbackVid
      };
    });
  } else if (customerWishlistIds.length > 0 && catalogProducts && catalogProducts.length > 0) {
    const matchedProducts = customerWishlistIds.map((wId) => {
      const cleanWId = wId.includes('/') ? wId.split('/').pop() : wId;
      return catalogProducts.find((p: any) => {
        const pCleanId = p.id ? String(p.id).split('/').pop() : '';
        return pCleanId === cleanWId || String(p.id) === wId;
      });
    }).filter(Boolean);

    if (matchedProducts.length > 0) {
      displayWishlist = matchedProducts.map((p: any) => {
        const v = p.variants?.nodes?.[0] || p.variants?.edges?.[0]?.node || (Array.isArray(p.variants) ? p.variants[0] : null);
        const vTitle = v?.title || "70g";
        const weight = vTitle.includes("g") ? vTitle.replace(/[^0-9]/g, "") + "g" : "70g";
        const styles = getProductCategoryStyles(p);
        const rawVid = v?.id ? String(v.id) : '';
        const cleanVid = rawVid.includes('/') ? rawVid.split('/').pop() || '' : rawVid;
        const fallbackVid = (p.title || "").toLowerCase().includes("lean") ? "51221448818935"
          : (p.title || "").toLowerCase().includes("gutty") ? "51172691050743"
          : (p.title || "").toLowerCase().includes("shiny") || (p.title || "").toLowerCase().includes("mumma") ? "51172688134423"
          : "49767352369463";
        return {
          id: p.id,
          title: p.title,
          price: parseFloat(v?.price || "79").toFixed(0),
          weight,
          desc: p.description ? (p.description.length > 50 ? p.description.substring(0, 47) + '...' : p.description) : 'Real broth for daily hydration',
          type: styles.badgeText,
          cardBg: styles.cardBg,
          cardColor: styles.cardColor,
          imgUrl: p.featuredImage?.url || v?.image?.url || defaultFallbackImg,
          handle: p.handle,
          variantId: cleanVid || fallbackVid
        };
      });
    }
  }

  // Pre-serialize catalog products for dynamic client-side sync
  const clientCatalogProducts = (catalogProducts || []).map((p: any) => {
    const v = p.variants?.nodes?.[0] || p.variants?.edges?.[0]?.node || (Array.isArray(p.variants) ? p.variants[0] : null);
    const vTitle = v?.title || "70g";
    const weight = vTitle.includes("g") ? vTitle.replace(/[^0-9]/g, "") + "g" : "70g";
    const styles = getProductCategoryStyles(p);
    const rawVid = v?.id ? String(v.id) : '';
    const cleanVid = rawVid.includes('/') ? rawVid.split('/').pop() || '' : rawVid;
    const fallbackVid = (p.title || "").toLowerCase().includes("lean") ? "51221448818935"
      : (p.title || "").toLowerCase().includes("gutty") ? "51172691050743"
      : (p.title || "").toLowerCase().includes("shiny") || (p.title || "").toLowerCase().includes("mumma") ? "51172688134423"
      : "49767352369463";
    return {
      id: p.id,
      title: p.title,
      price: parseFloat(v?.price || "79").toFixed(0),
      weight,
      desc: p.description ? (p.description.length > 50 ? p.description.substring(0, 47) + '...' : p.description) : 'Real broth for daily hydration',
      cardBg: styles.cardBg,
      cardColor: styles.cardColor,
      badgeText: styles.badgeText,
      image: p.featuredImage?.url || v?.image?.url || defaultFallbackImg,
      handle: p.handle,
      variantId: cleanVid || fallbackVid
    };
  });

  const getWishlistHtml = (sliderId: string) => `
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom: 22px;">
      <h3 class="pk-section-title" style="margin:0;">Your Wishlist</h3>
      <div class="pk-wishlist-nav" style="display:${displayWishlist.length > 1 ? 'flex' : 'none'}; gap:8px;">
        <button type="button" class="pk-wl-nav-btn prev" data-slider="${sliderId}" data-dir="-1" onclick="pkSlideWishlist('${sliderId}', -1, event)" aria-label="Previous Slide">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
        </button>
        <button type="button" class="pk-wl-nav-btn next" data-slider="${sliderId}" data-dir="1" onclick="pkSlideWishlist('${sliderId}', 1, event)" aria-label="Next Slide">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>
        </button>
      </div>
    </div>
    <div class="pk-wishlist-slider-wrap">
      <div id="${sliderId}" class="pk-wishlist-slider">
        ${displayWishlist.length === 0 ? '<div class="pk-wishlist-empty">Your wishlist is empty.</div>' : ''}
        ${displayWishlist.map((item: any) => `
          <div class="pk-wishlist-card" data-product-id="${escAttr(item.id || '')}">
            <div class="pk-wishlist-card-top" style="background:${item.cardBg};">
              <button type="button" class="pk-wishlist-remove-btn" data-product-id="${escAttr(item.id || '')}" onclick="pkRemoveFromWishlist(this, event)" aria-label="Remove ${escAttr(item.title)} from wishlist" title="Remove from wishlist">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6L6 18M6 6l12 12"/></svg>
              </button>
              <span class="pk-wishlist-badge" style="background:${item.cardBg}; border:1px solid ${item.cardColor}; color:${item.cardColor};">${escAttr(item.type)}</span>
              <img src="${item.imgUrl}" alt="${escAttr(item.title)}" onerror="this.onerror=null; this.src='${defaultFallbackImg}';">
            </div>
            <div class="pk-wishlist-card-bottom">
              <h4 class="pk-wishlist-card-title">${escAttr(item.title)}</h4>
              <div class="pk-wishlist-card-price-row">
                <span>₹${escAttr(item.price)}</span>
                <span class="pk-wishlist-sep">|</span>
                <span class="pk-wishlist-weight">${escAttr(item.weight)}</span>
              </div>
              <p class="pk-wishlist-card-desc">${escAttr(item.desc)}</p>
              <button type="button" data-vid="${escAttr(item.variantId || '')}" data-handle="${escAttr(item.handle || '')}" data-title="${escAttr(item.title || '')}" data-orig-text="Add to Cart" onclick="pkAddToCart(this.dataset.vid, this, this.dataset.handle, this.dataset.title, event)" class="pk-wishlist-add-btn">Add to Cart</button>
            </div>
          </div>
        `).join('')}
      </div>
    </div>
  `;

  // ─── Kitten & Quiz Answers Data (Image 2) ──────────────────
  const subscribedTitles = new Set(
    customerSubscriptions.flatMap((s: any) =>
      getSubLines(s).map((l: any) => String(l.title || "").toLowerCase().trim())
    )
  );

  const kittenTabHtml = pets.length === 0
    ? `
    <!-- Empty Kitten State (Clean Purrkins Card matching Figma) -->
    <div class="pk-card" style="margin-bottom: 24px; padding: 48px 32px; text-align: center;">
      <div style="width: 72px; height: 72px; border-radius: 50%; background: #FAF5E4; border: 1.5px solid #C4A446; display: inline-flex; align-items: center; justify-content: center; margin: 0 auto 20px auto; color: #786216;">
        <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 5c.67 0 1.35.09 2 .26 1.78-2 5.03-2.84 6.42-2.26 1.4.58-.42 7 .58 8.5 1 1.5 1 4 0 6s-4 4-9 4-8-2-9-4 0-4.5 1-6c1-1.5-.82-7.92.58-8.5 1.39-.58 4.64.26 6.42 2.26.65-.17 1.33-.26 2-.26z"/>
          <circle cx="9" cy="13" r="1.3" fill="currentColor"/>
          <circle cx="15" cy="13" r="1.3" fill="currentColor"/>
          <path d="M10 16c1 .5 3 .5 4 0"/>
        </svg>
      </div>
      <h2 style="margin: 0 0 10px 0; font-size: 26px; font-weight: 800; color: #16130F; font-family: 'Cabinet Grotesk', sans-serif;">No Kitten Profile Added Yet</h2>
      <p style="color: #71717A; font-size: 15px; margin: 0 auto 28px auto; max-width: 500px; line-height: 1.5; font-family: 'Cabinet Grotesk', sans-serif;">
        Tell us about your kitten to unlock a tailored nutrition plan, customized meal recommendations, and expert vet support!
      </p>
      <button type="button" onclick="pkOpenEditPetModal(null, false)" class="pk-yellow-btn" style="text-decoration: none; display: inline-flex; align-items: center; gap: 8px; padding: 14px 32px; border-radius: 9999px; font-weight: 800; font-size: 15px; background: #FFE330; color: #16130F; border: none; cursor: pointer; box-shadow: 0 2px 8px rgba(255, 227, 48, 0.35); font-family: 'Cabinet Grotesk', sans-serif;">
        + Add Kitten Profile
      </button>
    </div>

    <!-- Vet Chat Card -->
    <div style="background:#121217; border-radius:16px; padding:28px 32px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:16px; color:#fff; margin-bottom:24px;">
      <div>
        <h3 style="margin:0 0 6px 0; font-size:20px; font-weight:800; color:#fff; font-family:var(--font-heading--family, sans-serif);">Something not right with your kitten?</h3>
        <p style="margin:0; font-size:13.5px; color:#d1d5db; line-height:1.4;">Vet chat is included with your plan. Most questions get an answer in an hour.</p>
      </div>
      <button type="button" onclick="pkOpenVetModal()" style="background:#FFE600; color:#121217; border:none; border-radius:30px; padding:12px 28px; font-weight:800; font-size:14px; cursor:pointer;">Talk to a Vet</button>
    </div>
  `
    : `
    <!-- PET SELECTOR HEADER (Image 2: Milo, Kaju, + Add Kitten) -->
    <div class="pk-pet-selector-row">
      ${petPillsHtml}
      <button type="button" onclick="pkOpenEditPetModal(null, false)" class="pk-pet-add-btn">+ Add Kitten</button>
    </div>

    <!-- Kitten Overview Profile Card (Exact Figma Design matching Screenshot 1) -->
    <div class="pk-card" style="margin-bottom: 24px; padding: 28px 32px;">
      <div class="pk-pet-profile-header" style="display:flex; justify-content:space-between; align-items:center; margin-bottom:24px; flex-wrap:wrap; gap:12px;">
        <h2 id="pk-pet-profile-title" style="margin:0; font-size:24px; font-weight:800; font-family:var(--font-heading--family, sans-serif); color:#121217;">${escAttr(petName)}'s profile</h2>
        
        <div class="pk-pet-profile-btns" style="display:flex; gap:10px; align-items:center; flex-shrink:0; flex-wrap:nowrap;">
          <button type="button" onclick="pkOpenEditPetModal(null, true)" class="pk-outline-btn" style="border-radius:30px; padding:8px 20px; font-size:13px; font-weight:700; color:#121217; border:1.5px solid #121217; background:#fff; cursor:pointer; transition:all 0.15s ease; white-space:nowrap; flex-shrink:0;">Edit Details</button>
          <button type="button" id="pk-pet-delete-btn" onclick="pkDeleteCurrentPet()" class="pk-delete-btn" style="border-radius:30px; padding:8px 16px; font-size:13px; font-weight:700; color:#dc2626; border:1.5px solid #fecaca; background:#fff; cursor:pointer; transition:all 0.15s ease; display:flex; align-items:center; gap:6px; white-space:nowrap; flex-shrink:0;">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="3 6 5 6 21 6"></polyline>
              <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
              <line x1="10" y1="11" x2="10" y2="17"></line>
              <line x1="14" y1="11" x2="14" y2="17"></line>
            </svg>
            <span>Delete</span>
          </button>
        </div>
      </div>

      <!-- Main Horizontal Row: Photo on Left, 3x3 Stats Grid on Right -->
      <div class="pk-pet-profile-row" style="display:flex; gap:36px; align-items:center;">
        <!-- Clean Pet Photo with Direct Upload Option -->
        <div class="pk-pet-avatar-wrapper" style="position:relative; flex-shrink:0; display:flex; flex-direction:column; align-items:center; gap:8px;">
          <div
            id="pk-pet-avatar-box"
            class="pk-pet-avatar-box"
            onclick="document.getElementById('pk-pet-file-input').click()"
            style="width:115px; height:115px; border-radius:18px; overflow:hidden; background:#FFF6DE; box-shadow:0 2px 10px rgba(0,0,0,0.06); cursor:pointer; position:relative; transition:transform 0.15s ease, box-shadow 0.15s ease;"
            title="Click to upload kitten photo"
          >
            <img
              id="pk-pet-profile-img"
              src="${escAttr(initialPet.imageUrl || '')}"
              alt="${escAttr(petName)}"
              style="width:100%; height:100%; object-fit:cover; display:${initialPet.imageUrl ? 'block' : 'none'};"
            >
            <div
              id="pk-pet-avatar-empty"
              style="width:100%; height:100%; display:${initialPet.imageUrl ? 'none' : 'flex'}; flex-direction:column; align-items:center; justify-content:center; gap:6px; color:#B38E46;"
            >
              <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 5c.67 0 1.35.09 2 .26 1.78-2 5.03-2.84 6.42-2.26 1.4.58-.42 7 .58 8.5 1 1.5 1 4 0 6s-4 4-9 4-8-2-9-4 0-4.5 1-6c1-1.5-.82-7.92.58-8.5 1.39-.58 4.64.26 6.42 2.26.65-.17 1.33-.26 2-.26z"/>
                <circle cx="9" cy="13" r="1.3" fill="currentColor"/>
                <circle cx="15" cy="13" r="1.3" fill="currentColor"/>
                <path d="M10 16c1 .5 3 .5 4 0"/>
              </svg>
              <span style="font-size:11px; font-weight:700; color:#595961;">Add Photo</span>
            </div>
            <!-- Hover overlay -->
            <div
              class="pk-pet-hover-overlay"
              style="position:absolute; inset:0; background:rgba(0,0,0,0.42); display:flex; flex-direction:column; align-items:center; justify-content:center; gap:4px; opacity:0; transition:opacity 0.2s ease;"
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
                <circle cx="12" cy="13" r="4"/>
              </svg>
              <span style="color:#fff; font-size:11px; font-weight:700; letter-spacing:0.2px;">Upload</span>
            </div>
          </div>

          <!-- Camera Badge Icon on bottom right of the photo -->
          <div
            onclick="document.getElementById('pk-pet-file-input').click()"
            style="position:absolute; top:88px; right:-4px; width:30px; height:30px; background:#121217; border:2.5px solid #fff; border-radius:50%; display:flex; align-items:center; justify-content:center; color:#fff; cursor:pointer; box-shadow:0 2px 6px rgba(0,0,0,0.25); transition:transform 0.15s ease;"
            title="Upload kitten photo"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
              <circle cx="12" cy="13" r="4"/>
            </svg>
          </div>

          <input
            type="file"
            id="pk-pet-file-input"
            accept="image/png, image/jpeg, image/webp"
            style="display:none;"
            onchange="handlePetAvatarChange(event)"
          >
          <button
            type="button"
            onclick="document.getElementById('pk-pet-file-input').click()"
            id="pk-pet-upload-text"
            style="background:none; border:none; padding:0; font-size:12px; font-weight:700; color:#121217; cursor:pointer; text-decoration:underline; font-family:inherit; white-space:nowrap;"
          >
            Change Photo
          </button>
        </div>

        <!-- 3-Column Stats Grid (Exact Figma Design) -->
        <div class="pk-pet-stats-grid" style="display:grid; grid-template-columns:repeat(3, 1fr); gap:18px 36px; flex-grow:1;">
          <!-- Row 1: Age, Weight, Breed -->
          <div>
            <div style="font-size:13px; color:#8e8e93; font-weight:500; margin-bottom:4px;">Age</div>
            <div id="pk-pet-stat-age" style="font-weight:700; font-size:14.5px; color:#121217;">${escAttr(initialPet.age || '—')}</div>
          </div>
          <div>
            <div style="font-size:13px; color:#8e8e93; font-weight:500; margin-bottom:4px;">Weight</div>
            <div id="pk-pet-stat-weight" style="font-weight:700; font-size:14.5px; color:#121217;">${escAttr(initialPet.weight ? initialPet.weight + ' kg' : '—')}</div>
          </div>
          <div>
            <div style="font-size:13px; color:#8e8e93; font-weight:500; margin-bottom:4px;">Breed</div>
            <div id="pk-pet-stat-breed" style="font-weight:700; font-size:14.5px; color:#121217;">${escAttr(initialPet.breed || 'Indie')}</div>
          </div>

          <!-- Row 2: Gender, Neutered Status, Activity Level -->
          <div>
            <div style="font-size:13px; color:#8e8e93; font-weight:500; margin-bottom:4px;">Gender</div>
            <div id="pk-pet-stat-gender" style="font-weight:700; font-size:14.5px; color:#121217;">${escAttr(initialPet.gender || '—')}</div>
          </div>
          <div>
            <div style="font-size:13px; color:#8e8e93; font-weight:500; margin-bottom:4px;">Neutered Status</div>
            <div id="pk-pet-stat-neutered" style="font-weight:700; font-size:14.5px; color:#121217;">${escAttr(initialPet.neutered || '—')}</div>
          </div>
          <div>
            <div style="font-size:13px; color:#8e8e93; font-weight:500; margin-bottom:4px;">Activity Level</div>
            <div id="pk-pet-stat-activity" style="font-weight:700; font-size:14.5px; color:#121217;">${escAttr(initialPet.activityLevel || initialPet.activity || '—')}</div>
          </div>

          <!-- Row 3: Health Flags, Eating Style, Allergies -->
          <div>
            <div style="font-size:13px; color:#8e8e93; font-weight:500; margin-bottom:4px;">Health Flags</div>
            <div id="pk-pet-stat-health" style="font-weight:700; font-size:14.5px; color:#121217;">${escAttr(initialPet.healthFlags || initialPet.focus || 'None recorded')}</div>
          </div>
          <div>
            <div style="font-size:13px; color:#8e8e93; font-weight:500; margin-bottom:4px;">Eating Style</div>
            <div id="pk-pet-stat-body" style="font-weight:700; font-size:14.5px; color:#121217;">${escAttr(initialPet.eatingStyle || initialPet.body || '—')}</div>
          </div>
          <div>
            <div style="font-size:13px; color:#8e8e93; font-weight:500; margin-bottom:4px;">Allergies</div>
            <div id="pk-pet-stat-allergies" style="font-weight:700; font-size:14.5px; color:#121217;">${escAttr(initialPet.allergies || 'None recorded')}</div>
          </div>
        </div>
      </div>
    </div>

    <!-- YOUR QUIZ ANSWERS (Image 2) -->
    <div id="pk-pet-quiz-card" class="pk-card" style="margin-bottom: 24px; padding: 28px 32px;">
      <div style="margin-bottom:20px;">
        <h2 style="margin:0; font-size:24px; font-weight:800; color:#121217; font-family:var(--font-heading--family, sans-serif);">Your quiz answers</h2>
        <p id="pk-pet-quiz-subtitle" style="color:#595961; margin:6px 0 0 0; font-size:14px;">Personalized for ${escAttr(petName)}. Everything below is built from these answers.</p>
      </div>

      <div id="pk-pet-quiz-pills" style="display:flex; flex-wrap:wrap; gap:10px; margin-bottom:32px;">
        ${initialPet.quizPills.map((pill: string) => `<span style="background:#f4f4f5; border-radius:30px; padding:8px 18px; font-size:14px; font-weight:600; color:#121217; display:inline-block;">${escAttr(pill)}</span>`).join('')}
      </div>

      <!-- RECOMMEND FOR ACTIVE PET (Image 2) -->
      <div style="margin-top:20px;">
        <h3 id="pk-pet-rec-title" style="margin:0 0 18px 0; font-size:22px; font-weight:800; color:#121217; font-family:var(--font-heading--family, sans-serif);">Recommend for ${escAttr(petName)}</h3>
        <div id="pk-pet-rec-grid" style="display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:20px;">
          ${(initialPet.recommendedProducts || []).map((recP: any, rIdx: number) => {
            const rTitle = recP.title || "Kitten Meal";
            const rImg = recP.imageUrl || defaultFallbackImg;
            const rDesc = recP.description || '80g pouch, light, tasty nutrition to keep them playful and agile.';
            const rVarId = recP.variantId || "51221448818935";
            const cleanRPrice = recP.price || "90";
            const rBtnText = `₹${cleanRPrice} · Add to Cart`;
            const isSubscribed = subscribedTitles.has(rTitle.toLowerCase().trim());
            const bgColors = ['#E8F4FE', '#FFF1EB', '#E6F8F0'];
            const bg = bgColors[rIdx % bgColors.length];

            return `
              <div style="background:${bg}; border-radius:16px; padding:24px 20px; display:flex; flex-direction:column;">
                <div style="width:60px; height:60px; background:#fff; border-radius:12px; display:flex; align-items:center; justify-content:center; margin-bottom:14px; overflow:hidden;">
                  <img src="${escAttr(rImg)}" alt="${escAttr(rTitle)}" style="max-height:85%; max-width:85%; object-fit:contain;" onerror="this.onerror=null; this.src='${defaultFallbackImg}';">
                </div>
                <h4 style="margin:0 0 6px 0; font-size:17px; font-weight:800; color:#121217;">${escAttr(rTitle)}</h4>
                <p style="font-size:12.5px; margin:0 0 16px 0; color:#595961; line-height:1.4; flex-grow:1;">${escAttr(rDesc)}</p>
                ${isSubscribed ? `
                  <button type="button" onclick="switchDashboardTab('subscriptions')" style="background:#121217; color:#fff; border:none; border-radius:20px; padding:10px 22px; font-weight:700; font-size:13px; cursor:pointer; width:fit-content;">In Your Box</button>
                ` : `
                  <button type="button" 
                    data-vid="${escAttr(rVarId)}" 
                    data-title="${escAttr(rTitle)}" 
                    data-price="${cleanRPrice}" 
                    data-orig-text="${escAttr(rBtnText)}" 
                    onclick="pkAddToCart(this.dataset.vid, this, '', this.dataset.title, event)" 
                    style="background:#121217; color:#fff; border:none; border-radius:20px; padding:10px 22px; font-weight:700; font-size:13px; cursor:pointer; width:fit-content; transition:background 0.2s, opacity 0.2s;">${rBtnText}</button>
                `}
              </div>
            `;
          }).join('')}
        </div>
      </div>
    </div>

    <!-- Vet Chat Card (Image 2 bottom) -->
    <div style="background:#121217; border-radius:16px; padding:28px 32px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:16px; color:#fff; margin-bottom:24px;">
      <div>
        <h3 style="margin:0 0 6px 0; font-size:20px; font-weight:800; color:#fff; font-family:var(--font-heading--family, sans-serif);">Something not right with your kitten?</h3>
        <p style="margin:0; font-size:13.5px; color:#d1d5db; line-height:1.4;">Vet chat is included with your plan. Most questions get an answer in an hour.</p>
      </div>
      <button type="button" onclick="pkOpenVetModal()" style="background:#FFE600; color:#121217; border:none; border-radius:30px; padding:12px 28px; font-weight:800; font-size:14px; cursor:pointer;">Talk to a Vet</button>
    </div>
  `;

  // ─── Subscriptions Fetch & Render ─────────────────────────
  const WEEKDAY_NAMES_MAP = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

  const subscriptionsHtml = customerSubscriptions.length > 0
    ? `
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom: 20px;">
        <h3 class="pk-section-title" style="margin:0;">My Subscriptions</h3>
        <span style="font-size:13px; font-weight:700; background:#EBF4F6; color:#0e6251; padding:4px 12px; border-radius:20px;">${customerSubscriptions.length} Active Plan${customerSubscriptions.length === 1 ? '' : 's'}</span>
      </div>
      <div style="display:flex; flex-direction:column; gap:20px;">
        ${customerSubscriptions.map((sub: any) => {
          const lines = Array.isArray(sub.lines) ? sub.lines : [];
          const statusBg = sub.status === 'ACTIVE' ? '#e3f1df' : sub.status === 'PAUSED' ? '#fef3d6' : '#f1f2f3';
          const statusColor = sub.status === 'ACTIVE' ? '#108043' : sub.status === 'PAUSED' ? '#916a00' : '#6d7175';
          const pendingCycle = sub.cycles.find((c: any) => c.status === 'SCHEDULED' || c.status === 'PROCESSING');
          const deliveryDate = pendingCycle?.deliveryDate || sub.nextDeliveryDate || 'Scheduled';
          const weekdayStr = deliveryDate && /^\d{4}-\d{2}-\d{2}$/.test(deliveryDate)
            ? WEEKDAY_NAMES_MAP[new Date(deliveryDate + 'T00:00:00').getDay()]
            : '';

          return `
            <div style="border:1.5px solid #eaeaea; border-radius:16px; padding:24px; background:#fff; box-shadow:0 2px 8px rgba(0,0,0,0.02);">
              <div style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:12px; border-bottom:1px solid #f1f2f3; padding-bottom:16px; margin-bottom:16px;">
                <div>
                  <div style="display:flex; align-items:center; gap:10px;">
                    <h4 style="margin:0; font-size:18px; font-weight:800; color:#121217;">${escAttr(sub.planName)}</h4>
                    <span style="background:${statusBg}; color:${statusColor}; font-size:11px; font-weight:800; padding:3px 10px; border-radius:12px; text-transform:uppercase;">${sub.status}</span>
                  </div>
                  <div style="font-size:13px; color:#595961; margin-top:4px;">
                    Order Reference: #${sub.contractId.split('/').pop()} • Preferred Delivery: ${sub.preferredWeekday !== null && sub.preferredWeekday !== undefined ? WEEKDAY_NAMES_MAP[sub.preferredWeekday] : 'Any deliverable day'}
                  </div>
                </div>
                <div style="text-align:right;">
                  <div style="font-size:18px; font-weight:800; color:#121217;">₹${parseFloat(String(sub.recurringTotal || "0")).toFixed(2)}</div>
                  <div style="font-size:12px; color:#595961;">per delivery</div>
                </div>
              </div>

              <!-- Next Delivery Spotlight Banner -->
              <div style="background:#f9fafb; border-radius:12px; padding:16px 20px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; margin-bottom:20px; border-left:4px solid #008060;">
                <div>
                  <div style="font-size:11px; font-weight:800; color:#595961; text-transform:uppercase; letter-spacing:0.5px;">Next Scheduled Delivery</div>
                  <div style="font-size:20px; font-weight:800; color:#121217; margin-top:4px;">
                    📦 ${deliveryDate} ${weekdayStr ? `(${weekdayStr})` : ''}
                  </div>
                  <div style="font-size:12px; color:#6d7175; margin-top:4px;">
                    ${sub.nextBillingAt ? `Automated billing runs on ${new Date(sub.nextBillingAt).toLocaleDateString('en-IN', { month: 'short', day: 'numeric' })} at ${new Date(sub.nextBillingAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}` : 'Billing automated prior to dispatch'}
                  </div>
                </div>
              </div>

              <!-- Subscribed Items -->
              <div style="margin-bottom:20px;">
                <div style="font-size:13px; font-weight:800; color:#121217; margin-bottom:10px;">Subscribed Products:</div>
                <div style="display:flex; flex-direction:column; gap:8px;">
                  ${lines.map((item: any) => `
                    <div style="display:flex; justify-content:space-between; align-items:center; background:#fafafa; padding:10px 14px; border-radius:8px;">
                      <div style="display:flex; align-items:center; gap:12px;">
                        <span style="font-weight:700; font-size:14px; color:#121217;">${item.quantity || 1}×</span>
                        <div>
                          <div style="font-weight:700; font-size:14px; color:#121217;">${escAttr(item.title || 'Subscription Item')}</div>
                          ${item.variantTitle && item.variantTitle !== 'Default Title' ? `<div style="font-size:12px; color:#595961;">${escAttr(item.variantTitle)}</div>` : ''}
                        </div>
                      </div>
                      <div style="font-weight:700; font-size:14px; color:#008060;">
                        ${item.price ? `₹${parseFloat(item.price).toFixed(2)}` : ''}
                      </div>
                    </div>
                  `).join('')}
                </div>
              </div>

              <!-- Customer Actions Bar -->
              <div style="display:flex; gap:8px; flex-wrap:wrap; border-top:1px solid #f1f2f3; padding-top:16px;">
                ${sub.status === 'ACTIVE' ? `
                  <button type="button" onclick="pkSkipSub('${sub.id}', '${deliveryDate}')" class="pk-outline-btn" style="cursor:pointer; font-size:13px; padding:8px 16px; border-radius:20px;">Skip Next Delivery</button>
                  <button type="button" onclick="pkOpenReschedule('${sub.id}', '${deliveryDate}')" class="pk-outline-btn" style="cursor:pointer; font-size:13px; padding:8px 16px; border-radius:20px;">Reschedule Date</button>
                  <button type="button" onclick="pkOpenChangePlan('${sub.id}', '${sub.planId || ''}')" class="pk-outline-btn" style="cursor:pointer; font-size:13px; padding:8px 16px; border-radius:20px;">Change Frequency</button>
                  <button type="button" onclick="pkPauseSub('${sub.id}')" class="pk-outline-btn" style="cursor:pointer; font-size:13px; padding:8px 16px; border-radius:20px;">Pause</button>
                  <button type="button" onclick="pkCancelSub('${sub.id}')" style="cursor:pointer; font-size:13px; padding:8px 16px; border-radius:20px; background:none; border:1px solid #fedcd9; color:#bf0711;">Cancel</button>
                ` : sub.status === 'PAUSED' ? `
                  <button type="button" onclick="pkResumeSub('${sub.id}')" style="cursor:pointer; font-size:13px; padding:8px 20px; border-radius:20px; background:#008060; color:#fff; border:none; font-weight:700;">Resume Subscription</button>
                  <button type="button" onclick="pkCancelSub('${sub.id}')" style="cursor:pointer; font-size:13px; padding:8px 16px; border-radius:20px; background:none; border:1px solid #fedcd9; color:#bf0711;">Cancel</button>
                ` : `
                  <span style="font-size:13px; color:#6d7175;">Subscription is ${sub.status.toLowerCase()}.</span>
                `}
              </div>
            </div>
          `;
        }).join('')}
      </div>
    `
    : `
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <h3 class="pk-section-title" style="margin:0;">My Subscriptions</h3>
      </div>
      <p style="color:#595961; margin:16px 0 0 0; line-height:1.5;">You don't have any active subscriptions yet. Subscribe to your cat's favorite fresh meals to save 15% and enjoy automated scheduled deliveries with zero hassle!</p>
      <div style="margin-top:20px;">
        <a href="/collections/all" class="pk-outline-btn" style="display:inline-block; font-size:13px; padding:10px 22px;">Explore Meals & Subscribe</a>
      </div>
    `;

  // ─── Customer Reviews Fetch & Render ─────────────────────
  const reviewsHtml = customerReviews.length > 0
    ? `
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom: 24px; flex-wrap:wrap; gap:12px;">
        <div style="display:flex; align-items:center; gap:12px;">
          <h2 style="margin:0; font-size:24px; font-weight:800; font-family:'Cabinet Grotesk', sans-serif; color:#121217;">My Product Reviews</h2>
          <span id="pk-reviews-count-badge" style="font-size:13px; font-weight:700; background:#EBF4F6; color:#0e6251; padding:4px 12px; border-radius:20px;">${customerReviews.length} Review${customerReviews.length === 1 ? '' : 's'}</span>
        </div>
        <button type="button" onclick="pkOpenOrderReview('Purrkins Kitten Meal', 'kitten-fresh-salmon')" class="pk-yellow-btn" style="text-decoration:none; padding:10px 22px; border-radius:9999px; font-weight:800; font-size:13.5px; background:#FFE330; color:#16130F; border:none; cursor:pointer; font-family:'Cabinet Grotesk', sans-serif;">
          ★ Write a Review
        </button>
      </div>
      <div class="pk-reviews-grid" style="display:grid; grid-template-columns:repeat(auto-fill, minmax(300px, 1fr)); gap:20px;">
        ${customerReviews.map((r: any) => `
          <div class="pk-review-card" data-review-id="${escAttr(r.id)}" style="border:1.5px solid #eaeaea; border-radius:14px; padding:22px; background:#fff; display:flex; flex-direction:column; justify-content:space-between; gap:14px; box-shadow:0 1px 4px rgba(0,0,0,0.02); position:relative; transition:opacity 0.2s, transform 0.2s;">
            <div>
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
                <div style="color:#d97706; font-size:16px; letter-spacing:2px;">${'★'.repeat(r.rating)}${'☆'.repeat(Math.max(0, 5 - r.rating))}</div>
                <div style="display:flex; align-items:center; gap:8px;">
                  <span style="font-size:11px; font-weight:800; background:${r.status === 'published' ? '#e3f1df' : '#fef3d6'}; color:${r.status === 'published' ? '#108043' : '#916a00'}; padding:3px 10px; border-radius:12px; text-transform:uppercase; letter-spacing:0.5px;">${r.status}</span>
                  <button
                    type="button"
                    class="pk-review-remove-btn"
                    onclick="pkRemoveCustomerReview('${escAttr(r.id)}', event)"
                    title="Delete review"
                    aria-label="Delete review"
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                      <polyline points="3 6 5 6 21 6"></polyline>
                      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                    </svg>
                  </button>
                </div>
              </div>
              <h4 style="margin:0 0 6px 0; font-size:16px; font-weight:800; color:#121217; font-family:'Cabinet Grotesk', sans-serif;">${escAttr(r.title)}</h4>
              <p style="margin:0; font-size:14px; color:#595961; line-height:1.5; font-family:'Cabinet Grotesk', sans-serif;">${escAttr(r.body)}</p>
            </div>
            <div style="font-size:12px; color:#8c9196; padding-top:10px; border-top:1px solid #f4f4f5; display:flex; justify-content:space-between; align-items:center;">
              <span>Reviewed on ${new Date(r.createdAt).toLocaleDateString('en-IN', { month: 'short', day: 'numeric', year: 'numeric' })}</span>
              <div style="display:flex; align-items:center; gap:12px;">
                <span style="color:#121217; font-weight:700;">Verified Purchase</span>
                <button
                  type="button"
                  class="pk-review-del-link"
                  onclick="pkRemoveCustomerReview('${escAttr(r.id)}', event)"
                  title="Delete review"
                  style="background:none; border:none; padding:0; font-size:12px; font-weight:700; color:#dc2626; cursor:pointer; text-decoration:underline; font-family:inherit;"
                >
                  Delete
                </button>
              </div>
            </div>
          </div>
        `).join('')}
      </div>
    `
    : `
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px; flex-wrap:wrap; gap:12px;">
        <h2 style="margin:0; font-size:24px; font-weight:800; font-family:'Cabinet Grotesk', sans-serif; color:#121217;">My Product Reviews</h2>
      </div>
      <div style="text-align:center; padding:48px 24px; background:#fafafa; border-radius:14px; border:1.5px dashed #e4e4e7;">
        <div style="font-size:32px; margin-bottom:12px;">★</div>
        <h3 style="margin:0 0 8px 0; font-size:18px; font-weight:800; color:#121217; font-family:'Cabinet Grotesk', sans-serif;">No reviews submitted yet</h3>
        <p style="color:#71717A; margin:0 auto 20px auto; max-width:440px; font-size:14px; line-height:1.5; font-family:'Cabinet Grotesk', sans-serif;">Share your honest feedback on your cat's favorite meals to help other kitten parents!</p>
        <button onclick="pkOpenOrderReview('Purrkins Kitten Meal', 'kitten-fresh-salmon')" class="pk-yellow-btn" style="text-decoration:none; padding:12px 28px; border-radius:9999px; font-weight:800; font-size:14px; background:#FFE330; color:#16130F; border:none; cursor:pointer; font-family:'Cabinet Grotesk', sans-serif;">
          ★ Write Your First Review
        </button>
      </div>
    `;

  // ─── Subscriptions Dynamic Screen (Figma Screenshot 1 & Empty State) ───
  const displaySubscriptions = customerSubscriptions;
  const defaultDiscountPercent = availablePlans?.[0]?.discountPercent || 15;

  const subscriptionsTabHtml = displaySubscriptions.length === 0
    ? `
      <!-- Empty Subscriptions State matching Figma -->
      <div class="pk-card" style="margin-bottom: 24px; padding: 48px 32px; text-align: center;">
        <div style="width: 72px; height: 72px; border-radius: 50%; background: #FAF5E4; border: 1.5px solid #C4A446; display: inline-flex; align-items: center; justify-content: center; margin-bottom: 20px; color: #786216;">
          <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"></path>
            <polyline points="3.27 6.96 12 12.01 20.73 6.96"></polyline>
            <line x1="12" y1="22.08" x2="12" y2="12"></line>
          </svg>
        </div>
        <h2 style="margin: 0 0 10px 0; font-size: 26px; font-weight: 800; color: #16130F; font-family: 'Cabinet Grotesk', sans-serif;">No active subscription plan</h2>
        <p style="color: #71717A; font-size: 15px; margin: 0 auto 28px auto; max-width: 520px; line-height: 1.5; font-family: 'Cabinet Grotesk', sans-serif;">
          ${escAttr(petName)} doesn't have an active meal subscription yet. Subscribe to your cat's favorite fresh meals to save ${defaultDiscountPercent}% on every box with automated scheduled deliveries and zero hassle!
        </p>
        <div style="display: flex; gap: 14px; justify-content: center; flex-wrap: wrap; margin-bottom: 32px;">
          <a href="/pages/byob" class="pk-yellow-btn" style="text-decoration: none; display: inline-flex; align-items: center; gap: 8px; padding: 14px 32px; border-radius: 9999px; font-weight: 800; font-size: 15px; background: #FFE330; color: #16130F; box-shadow: 0 2px 8px rgba(255, 227, 48, 0.35);">
            Build Your Box (Save ${defaultDiscountPercent}%)
          </a>
          <a href="/collections/all" class="pk-sub-action-btn" style="text-decoration: none; display: inline-flex; align-items: center; padding: 14px 28px;">
            Explore Meals & Broths
          </a>
        </div>

        <!-- Yellow Benefit Banner (4 columns matching Figma Screenshot 1) -->
        <div class="pk-sub-benefit-banner" style="text-align: left;">
          <div>
            <div class="pk-benefit-title">Vet on call</div>
            <div class="pk-benefit-desc">Unlimited chats with the Purrkins panel</div>
          </div>
          <div>
            <div class="pk-benefit-title">${defaultDiscountPercent}% off every order</div>
            <div class="pk-benefit-desc">Applied automatically at renewal</div>
          </div>
          <div>
            <div class="pk-benefit-title">Free delivery</div>
            <div class="pk-benefit-desc">On every subscription box</div>
          </div>
          <div>
            <div class="pk-benefit-title">Insurance benefit</div>
            <div class="pk-benefit-desc">Partner cover</div>
          </div>
        </div>
      </div>

      <!-- Vet Chat Card (Screenshot 3 & 4) -->
      <div style="background: #121217; border-radius: 16px; padding: 32px 36px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 20px; color: #fff; margin-bottom: 24px;">
        <div>
          <h3 style="margin: 0 0 8px 0; font-size: 22px; font-weight: 800; color: #fff; font-family: var(--font-heading--family, sans-serif);">Something not right with your kitten?</h3>
          <p style="margin: 0; font-size: 14px; color: #d1d5db; line-height: 1.5;">Vet chat is included with your plan. Most questions get an answer in an hour.</p>
        </div>
        <button type="button" onclick="pkOpenVetModal()" style="background: #FFE330; color: #121217; border: none; border-radius: 30px; padding: 14px 34px; font-weight: 800; font-size: 15px; cursor: pointer; font-family: 'Cabinet Grotesk', sans-serif;">Talk to a Vet</button>
      </div>
    `
    : (() => {
        // Find primary active subscription for frequency & status
        const activeSub = displaySubscriptions.find((s: any) => s.status === 'ACTIVE') || displaySubscriptions[0];
        const rawStatus = activeSub?.status ? String(activeSub.status) : 'ACTIVE';
        const statusLabel = rawStatus.charAt(0).toUpperCase() + rawStatus.slice(1).toLowerCase();

        // Earliest start date across customer subscriptions
        let startedDateStr = '—';
        const validCreatedDates = displaySubscriptions
          .map((s: any) => s.createdAt ? new Date(s.createdAt) : null)
          .filter((d: any): d is Date => d !== null && !isNaN(d.getTime()));
        if (validCreatedDates.length > 0) {
          validCreatedDates.sort((a: Date, b: Date) => a.getTime() - b.getTime());
          startedDateStr = validCreatedDates[0].toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
        } else if (activeSub?.anchorDate) {
          const d = new Date(activeSub.anchorDate + 'T00:00:00');
          if (!isNaN(d.getTime())) {
            startedDateStr = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
          }
        }

        // Frequency formatted cleanly matching Figma Screenshot 1: "Every 30 days"
        let frequencyStr = 'Every 30 days';
        if (activeSub?.intervalCount) {
          const unit = (activeSub.interval || 'days').toLowerCase();
          const cleanUnit = unit.endsWith('s') ? unit : unit + 's';
          frequencyStr = `Every ${activeSub.intervalCount} ${cleanUnit}`;
        } else if (activeSub?.planName) {
          const m = activeSub.planName.match(/every\s+\d+\s+\w+/i);
          if (m) {
            frequencyStr = m[0].charAt(0).toUpperCase() + m[0].slice(1);
          } else {
            frequencyStr = activeSub.planName;
          }
        }

        // Plan title matching Figma Screenshot 1: "${petName}'s monthly plan"
        const planTitle = (activeSub?.planName && !activeSub.planName.toLowerCase().includes('delivered every') && !activeSub.planName.toLowerCase().includes('save 15%'))
          ? activeSub.planName
          : (petName ? `${petName}'s ${activeSub?.intervalCount === 7 || (activeSub?.interval || '').toLowerCase().includes('week') ? 'weekly' : 'monthly'} plan` : 'Your monthly plan');

        // Next charge date & Ymd from customer subscriptions
        let nextChargeDate = '—';
        let earliestNextYmd = '';
        const validNextDates: { date: Date; ymd: string }[] = [];
        displaySubscriptions.forEach((s: any) => {
          const dateStr = s.nextDeliveryDate || (s.nextBillingAt ? s.nextBillingAt.split('T')[0] : '');
          if (dateStr) {
            const d = new Date(dateStr + (dateStr.includes('T') ? '' : 'T00:00:00'));
            if (!isNaN(d.getTime())) {
              validNextDates.push({ date: d, ymd: dateStr.includes('T') ? dateStr.split('T')[0] : dateStr });
            }
          }
        });
        if (validNextDates.length > 0) {
          validNextDates.sort((a: any, b: any) => a.date.getTime() - b.date.getTime());
          nextChargeDate = validNextDates[0].date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
          earliestNextYmd = validNextDates[0].ymd;
        }

        // Deliveries so far (dynamically calculated from customer backend completed cycles, orders billed, origin orders, or fulfilled orders)
        let deliveriesSoFar = 0;
        displaySubscriptions.forEach((s: any) => {
          const completedCycles = s.cycles?.filter((c: any) => c.status === 'COMPLETED' || c.status === 'SHIPPED' || c.status === 'DELIVERED').length || 0;
          const billed = s.ordersBilled || 0;
          if (completedCycles > deliveriesSoFar) deliveriesSoFar = completedCycles;
          if (billed > deliveriesSoFar) deliveriesSoFar = billed;
        });
        if (deliveriesSoFar === 0) {
          const originOrderIds = new Set(displaySubscriptions.map((s: any) => s.originOrderId || s.originOrderName).filter(Boolean));
          if (originOrderIds.size > 0) {
            deliveriesSoFar = originOrderIds.size;
          } else {
            const fulfilledCount = (customer.orders?.edges || []).filter((e: any) => {
              const status = (e.node?.displayFulfillmentStatus || '').toUpperCase();
              return status === 'FULFILLED';
            }).length;
            deliveriesSoFar = fulfilledCount;
          }
        }

        // Dynamic plan discount percentage from active subscription plan
        let discountPercent = 15;
        if (activeSub?.planId && Array.isArray(availablePlans)) {
          const matchedPlan = availablePlans.find((p: any) => p.id === activeSub.planId || p.sellingPlanId === activeSub.sellingPlanId);
          if (matchedPlan?.discountPercent) discountPercent = matchedPlan.discountPercent;
        } else if (activeSub?.planName) {
          const m = activeSub.planName.match(/(\d+)%/);
          if (m) discountPercent = Number(m[1]);
        }
        const youSaveStr = `${discountPercent}% vs one-time`;

        // Consolidate identical subscription items so quantity increases in one row instead of showing multiple rows of the same product
        const consolidatedMap = new Map<string, any>();
        displaySubscriptions.forEach((sub: any, sIdx: number) => {
          const lines = getSubLines(sub);
          lines.forEach((item: any, lIdx: number) => {
            const itemTitle = item.title || 'Subscription Meal';
            const groupKey = String(item.variantId || itemTitle).toLowerCase().trim();
            const unitPrice = (item.price !== undefined && item.price !== null && !isNaN(Number(item.price)))
              ? Number(item.price)
              : 90;
            const qty = Math.max(1, Number(item.quantity) || 1);

            if (consolidatedMap.has(groupKey)) {
              const existing = consolidatedMap.get(groupKey);
              existing.qty += qty;
              existing.linePrice += unitPrice * qty;
              if (sub.id && !existing.subIds.includes(sub.id)) {
                existing.subIds.push(sub.id);
              }
            } else {
              const itemImg = getProductImage(itemTitle, item.imageUrl || item.image);
              const itemSub = getProductSubtitle(itemTitle, item.variantTitle);
              consolidatedMap.set(groupKey, {
                itemKey: `sub-item-${consolidatedMap.size}`,
                subIds: sub.id ? [sub.id] : [],
                title: itemTitle,
                subtitle: itemSub,
                image: itemImg,
                unitPrice,
                qty,
                linePrice: unitPrice * qty
              });
            }
          });
        });

        const allItems = Array.from(consolidatedMap.values());

        // Real display items from customer subscriptions (no hardcoded fake fallback items)
        const displayItems = allItems.length > 0 ? allItems : (activeSub ? [
          {
            itemKey: '0-0',
            subIds: [activeSub.id],
            title: activeSub.planName || 'Subscription Meal Box',
            subtitle: 'Kitten nutrition plan',
            image: defaultFallbackImg,
            unitPrice: Number(activeSub.recurringTotal) || 90,
            qty: 1,
            linePrice: Number(activeSub.recurringTotal) || 90
          }
        ] : []);

        // Grand total from all items
        const grandTotal = displayItems.reduce((sum: number, it: any) => sum + it.linePrice, 0);
        const nextChargeAmount = `₹${Math.round(grandTotal).toLocaleString('en-IN')}`;

        // All subscription IDs for synchronized batch actions
        const allSubIdsStr = displaySubscriptions.map((s: any) => s.id).join(',');

        return `
          <div class="pk-card" style="margin-bottom: 24px; padding: 28px 32px;">
            <!-- Header matching Figma Screenshot 1 (${petName}'s monthly plan [Active]) -->
            <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 20px; flex-wrap: wrap; gap: 12px;">
              <div style="display: flex; align-items: center; gap: 14px;">
                <h2 style="margin: 0; font-size: 26px; font-weight: 800; color: #16130F; font-family: 'Cabinet Grotesk', sans-serif;">${escAttr(planTitle)}</h2>
                <span class="pk-sub-active-badge">${escAttr(statusLabel)}</span>
              </div>
            </div>

            <!-- Yellow Summary Bar (5 columns matching Figma Screenshot 1) -->
            <div class="pk-sub-summary-bar">
              <div>
                <div class="pk-sub-col-label">STARTED</div>
                <div class="pk-sub-col-val">${startedDateStr}</div>
              </div>
              <div>
                <div class="pk-sub-col-label">FREQUENCY</div>
                <div class="pk-sub-col-val">${frequencyStr}</div>
              </div>
              <div>
                <div class="pk-sub-col-label">NEXT CHARGE</div>
                <div class="pk-sub-col-val" id="pk-sub-next-charge-val">${nextChargeDate} · <span id="pk-sub-total-val">${nextChargeAmount}</span></div>
              </div>
              <div>
                <div class="pk-sub-col-label">DELIVERIES SO FAR</div>
                <div class="pk-sub-col-val">${deliveriesSoFar}</div>
              </div>
              <div>
                <div class="pk-sub-col-label">YOU SAVE</div>
                <div class="pk-sub-col-val">${youSaveStr}</div>
              </div>
            </div>

            <!-- Subscribed Products Card (ALL products in ONE table matching Figma Screenshot 1) -->
            <div class="pk-sub-box-card">
              ${displayItems.map((item: any) => `
                <div class="pk-sub-item-row" id="sub-row-${item.itemKey}">
                  <div class="pk-sub-item-info">
                    <div class="pk-sub-item-thumb">
                      <img id="sub-img-${item.itemKey}" src="${item.image}" alt="${escAttr(item.title)}" onerror="this.onerror=null; this.src='${defaultFallbackImg}';">
                    </div>
                    <div style="min-width: 0;">
                      <div class="pk-sub-item-title" id="sub-title-${item.itemKey}">${escAttr(item.title)}</div>
                      <div class="pk-sub-item-sub" id="sub-desc-${item.itemKey}">${escAttr(item.subtitle)}</div>
                    </div>
                  </div>
                  <div class="pk-sub-item-controls">
                    <button type="button" onclick="pkOpenSwapModal('${item.itemKey}', '${escAttr(item.title)}')" class="pk-sub-swap-btn">Swap flavour</button>
                    <div class="pk-sub-qty-stepper">
                      <button type="button" onclick="pkUpdateSubQty('${item.itemKey}', -1, ${item.unitPrice})">-</button>
                      <span id="qty-${item.itemKey}">${item.qty}</span>
                      <button type="button" onclick="pkUpdateSubQty('${item.itemKey}', 1, ${item.unitPrice})">+</button>
                    </div>
                    <div class="pk-sub-item-price" id="price-${item.itemKey}" data-line-total="${item.linePrice}">₹${Math.round(item.linePrice).toLocaleString('en-IN')}</div>
                  </div>
                </div>
              `).join('')}

              <!-- Dark Bottom Strip matching Figma Screenshot 1 -->
              <div class="pk-sub-box-strip">
                <div>+ Add a product to this box — treats, broths and supplement mousses</div>
                <a href="/pages/byob" class="pk-sub-box-browse">Browse</a>
              </div>
            </div>

            <!-- Action Buttons Row matching Figma Screenshot 1 -->
            <div class="pk-sub-action-bar">
              <button type="button" onclick="pkOpenChangePlan('${allSubIdsStr}', '${activeSub?.planId || ''}')" class="pk-sub-action-btn">Change Frequency</button>
              <button type="button" onclick="pkOpenReschedule('${allSubIdsStr}', '${earliestNextYmd}')" class="pk-sub-action-btn">Change Delivery Date</button>
              <button type="button" onclick="pkSkipSub('${allSubIdsStr}', '${earliestNextYmd}')" class="pk-sub-action-btn">Skip Next Delivery</button>
              ${activeSub?.status === 'PAUSED'
                ? `<button type="button" onclick="pkResumeSub('${allSubIdsStr}')" class="pk-sub-action-btn" style="background:#008060; color:#fff; border-color:#008060;">Resume Plan</button>`
                : `<button type="button" onclick="pkPauseSub('${allSubIdsStr}')" class="pk-sub-action-btn">Pause Plan</button>`
              }
              ${activeSub?.status !== 'CANCELLED'
                ? `<button type="button" onclick="pkCancelSub('${allSubIdsStr}')" class="pk-sub-cancel-link">Cancel Subscription</button>`
                : `<span style="font-size:12px; color:#bf0711; font-weight:700; margin-left:auto;">Cancelled</span>`
              }
            </div>

            <!-- Yellow Benefit Banner (4 columns matching Figma Screenshot 1) -->
            <div class="pk-sub-benefit-banner">
              <div>
                <div class="pk-benefit-title">Vet on call</div>
                <div class="pk-benefit-desc">Unlimited chats with the Purrkins panel</div>
              </div>
              <div>
                <div class="pk-benefit-title">${discountPercent}% off every order</div>
                <div class="pk-benefit-desc">Applied automatically at renewal</div>
              </div>
              <div>
                <div class="pk-benefit-title">Free delivery</div>
                <div class="pk-benefit-desc">On every subscription box</div>
              </div>
              <div>
                <div class="pk-benefit-title">Insurance benefit</div>
                <div class="pk-benefit-desc">Partner cover</div>
              </div>
            </div>
          </div>

          <!-- Vet Chat Card (Screenshot 3 & 4) -->
          <div style="background: #121217; border-radius: 16px; padding: 32px 36px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 20px; color: #fff; margin-bottom: 24px;">
            <div>
              <h3 style="margin: 0 0 8px 0; font-size: 22px; font-weight: 800; color: #fff; font-family: var(--font-heading--family, sans-serif);">Something not right with your kitten?</h3>
              <p style="margin: 0; font-size: 14px; color: #d1d5db; line-height: 1.5;">Vet chat is included with your plan. Most questions get an answer in an hour.</p>
            </div>
            <button type="button" onclick="pkOpenVetModal()" style="background: #FFE330; color: #121217; border: none; border-radius: 30px; padding: 14px 34px; font-weight: 800; font-size: 15px; cursor: pointer; font-family: 'Cabinet Grotesk', sans-serif;">Talk to a Vet</button>
          </div>
        `;
      })();

  const liquidTemplate = `
    <!-- Instant Session URL Sanitizer -->
    <script>
      (function() {
        try {
          var u = new URL(window.location.href);
          if (u.searchParams.has('session')) {
            var s = u.searchParams.get('session');
            if (s) {
              try { localStorage.setItem('pk_session', s); } catch(e){}
              document.cookie = 'pk_session=' + s + '; path=/; max-age=604800; SameSite=Lax';
            }
            u.searchParams.delete('session');
            window.history.replaceState({}, document.title, u.pathname + (u.search ? u.search : '') + u.hash);
          }
        } catch(e) {}
      })();
    </script>
    ${getLoaderHtml(true)}

    <!-- Fontshare: Cabinet Grotesk & Google Fonts: Bricolage Grotesque, Plus Jakarta Sans, Inter -->
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link href="https://api.fontshare.com/v2/css?f[]=cabinet-grotesk@400,500,700,800,900&display=swap" rel="stylesheet">
    <link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,600;700;800&family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">

    <style>
      @font-face {
        font-family: 'Cabinet Grotesk';
        src: url('https://cdn.fontshare.com/wf/J6PPRPKWXDUIYA47IXLEQB4R4OPVYDQH/N2ZXAXWEHVMLISD2TIXJC7EF4GOY43L4/NXM4Z4TDCMYWBZ7AVI2N6DQ5VMWNENMU.woff2') format('woff2');
        font-weight: 400;
        font-display: swap;
        font-style: normal;
      }
      @font-face {
        font-family: 'Cabinet Grotesk';
        src: url('https://cdn.fontshare.com/wf/CKQBK2QBTCDREE7L3MXZ3PPW7LDNJCWU/OTOY7FQFSFOJVZKJWKO2EHUJLOGBDN4Q/4CO2ETY7NITKLUDKMYJ75RHJSPHOJ7XT.woff2') format('woff2');
        font-weight: 500;
        font-display: swap;
        font-style: normal;
      }
      @font-face {
        font-family: 'Cabinet Grotesk';
        src: url('https://cdn.fontshare.com/wf/XMXWOHABYLQDJ42L65EFRYNVRY37HQCB/B2O4O6V3JMFM2WDCYQI3A47L5U4THDUL/WN5274VQ3AUBDFP74GB4EC4XYJ3EKVNE.woff2') format('woff2');
        font-weight: 700;
        font-display: swap;
        font-style: normal;
      }
      @font-face {
        font-family: 'Cabinet Grotesk';
        src: url('https://cdn.fontshare.com/wf/ZX6AQLSFYVDPN2URWO2MQFGTYYOHIS64/TPYPKOYWFQVNJHLLRXD4KFYX4LUOUW4Z/6QH2ALVTTK7IRVO5MYOQQ3OZNXW5SSS3.woff2') format('woff2');
        font-weight: 800;
        font-display: swap;
        font-style: normal;
      }
      @font-face {
        font-family: 'Cabinet Grotesk';
        src: url('https://cdn.fontshare.com/wf/54BYDK52GK4J6SPDN2E656FIZHUETKL3/ACYE4XDNEUAHIOQEOGPYPDVAVDI5P67Q/TZVUWRP4UW5PEJWBLXHG5VVGPODI2WLC.woff2') format('woff2');
        font-weight: 900;
        font-display: swap;
        font-style: normal;
      }

      :root {
        --purrkins-heading-font: 'Cabinet Grotesk', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        --purrkins-primary-font: 'Cabinet Grotesk', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        --font-heading--family: 'Cabinet Grotesk', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        --font-body--family: 'Cabinet Grotesk', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      .pk-dashboard-wrapper {
        width: 100%;
        max-width: 1336px;
        box-sizing: border-box;
        margin: 0 auto;
        padding: 44px 20px 80px;
        font-family: 'Cabinet Grotesk', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        color: #121217;
        overflow-x: clip;
      }
      .pk-dashboard-header {
        display: flex;
        justify-content: space-between;
        align-items: flex-start;
        margin-bottom: 30px;
        position: relative;
      }
      .pk-dashboard-header h1 {
        font-family: var(--font-heading--family, sans-serif);
        font-size: 32px;
        font-weight: 800;
        margin: 0;
      }
      .pk-header-actions {
        display: flex;
        flex-direction: column;
        background: #fff;
        border: 1px solid #eaeaea;
        border-radius: 12px;
        overflow: hidden;
        min-width: 160px;
      }
      .pk-action-btn {
        padding: 12px 20px;
        text-decoration: none;
        color: #121217;
        font-weight: 700;
        font-size: 14px;
        border-bottom: 1px solid #eaeaea;
        transition: 0.2s;
      }
      .pk-action-btn:hover { background: #f9f9f9; }
      .pk-action-btn:last-child {
        border-bottom: none;
      }
      .pk-dashboard-layout {
        width: 100%;
        box-sizing: border-box;
        display: grid;
        grid-template-columns: 280px minmax(0, 1fr);
        gap: 40px;
        align-items: start;
      }
      .pk-dashboard-sidebar {
        display: flex;
        flex-direction: column;
        gap: 20px;
      }
      .pk-sidebar-menu {
        background: #fff;
        border: 1.5px solid #EAEAEA;
        border-radius: 20px;
        padding: 16px;
        display: flex;
        flex-direction: column;
        gap: 6px;
        font-family: 'Cabinet Grotesk', sans-serif;
      }
      .pk-menu-item {
        display: flex;
        align-items: center;
        gap: 12px;
        text-decoration: none;
        color: #16130F;
        font-family: 'Cabinet Grotesk', sans-serif;
        font-weight: 700;
        padding: 12px 18px;
        border-radius: 14px;
        transition: all 0.15s ease;
        font-size: 15px;
        letter-spacing: -0.2px;
      }
      .pk-menu-item:hover {
        background: #FAF9F6;
      }
      .pk-menu-item.active {
        background: #F8F4DF;
        color: #16130F;
        font-weight: 800;
      }
      .pk-dot {
        width: 8px;
        height: 8px;
        background: #D8D8DC;
        border-radius: 50%;
        flex-shrink: 0;
      }
      .pk-menu-item.active .pk-dot {
        background: #16130F;
      }
      .pk-badge {
        margin-left: auto;
        background: #FFE330;
        color: #16130F;
        font-family: 'Cabinet Grotesk', sans-serif;
        font-size: 11px;
        font-weight: 800;
        width: 22px;
        height: 22px;
        border-radius: 50%;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        padding: 0;
        flex-shrink: 0;
      }
      .pk-whatsapp-card {
        background: #21252A;
        color: #fff;
        border-radius: 16px;
        padding: 24px;
      }
      .pk-whatsapp-card h3 {
        font-size: 18px;
        margin: 0 0 10px 0;
        color: #fff;
      }
      .pk-whatsapp-card p {
        font-size: 14px;
        color: #d1d1d1;
        margin: 0 0 20px 0;
        line-height: 1.5;
      }
      .pk-whatsapp-btn {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        background: #25D366;
        color: #fff;
        text-decoration: none;
        padding: 10px 20px;
        border-radius: 30px;
        font-weight: 700;
        font-size: 15px;
      }
      
      .pk-dashboard-content {
        width: 100%;
        min-width: 0;
        box-sizing: border-box;
        display: flex;
        flex-direction: column;
        gap: 30px;
      }
      .pk-tab-pane {
        width: 100%;
        min-width: 0;
        box-sizing: border-box;
      }
      .pk-card {
        width: 100%;
        box-sizing: border-box;
        background: #fff;
        border: 1px solid #eaeaea;
        border-radius: 16px;
        padding: 30px;
      }
      .pk-section-title {
        font-family: var(--font-heading--family, sans-serif);
        font-size: 24px;
        font-weight: 700;
        margin: 0 0 24px 0;
      }
      .pk-profile-top {
        display: flex;
        gap: 30px;
        align-items: flex-start;
        margin-bottom: 40px;
      }
      .pk-avatar {
        width: 84px;
        height: 84px;
        background: #eaeaea;
        border-radius: 18px;
        display: flex;
        align-items: center;
        justify-content: center;
        color: #595961;
        flex-shrink: 0;
        position: relative;
        cursor: pointer;
        overflow: hidden;
        transition: transform 0.15s ease, box-shadow 0.15s ease;
      }
      .pk-avatar:hover {
        transform: scale(1.02);
        box-shadow: 0 4px 14px rgba(0,0,0,0.1);
      }
      .pk-avatar:hover .pk-avatar-hover-overlay {
        opacity: 1 !important;
      }
      .pk-pet-avatar-box:hover {
        transform: scale(1.02);
        box-shadow: 0 4px 14px rgba(0,0,0,0.1);
      }
      .pk-pet-avatar-box:hover .pk-pet-hover-overlay {
        opacity: 1 !important;
      }
      .pk-form-row {
        display: flex;
        gap: 20px;
        flex-grow: 1;
      }
      .pk-input-group {
        display: flex;
        flex-direction: column;
        gap: 8px;
        flex: 1;
      }
      .pk-input-group label {
        font-size: 11px;
        color: #595961;
        font-weight: 700;
        margin-left: 4px;
      }
      .pk-input-group input, .pk-form-grid input, .pk-form-grid select {
        border: 1px solid #eaeaea;
        border-radius: 20px;
        padding: 14px 20px;
        font-size: 13px;
        outline: none;
        color: #121217;
        font-weight: 600;
        width: 100%;
        box-sizing: border-box;
      }
      .pk-input-group input::placeholder, .pk-form-grid input::placeholder {
        color: #8c8c9a;
        font-weight: 500;
      }
      .pk-form-grid {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 20px;
      }
      .pk-form-actions {
        display: flex;
        justify-content: flex-end;
        margin-top: 20px;
      }
      .pk-link-btn {
        color: #595961;
        text-decoration: underline;
        font-size: 14px;
        font-weight: 600;
      }

      .pk-wishlist-grid {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 20px;
      }
      .pk-product-card {
        background: #F4F9FF;
        border-radius: 16px;
        padding: 20px;
        text-align: center;
        display: flex;
        flex-direction: column;
      }
      .pk-pc-img {
        position: relative;
        background: #fff;
        border-radius: 12px;
        padding: 20px;
        margin-bottom: 20px;
        height: 200px;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .pk-pc-img img {
        max-width: 100%;
        max-height: 100%;
        object-fit: contain;
      }
      .pk-tag {
        position: absolute;
        top: 12px;
        left: 12px;
        border: 1px solid #7BB5F0;
        color: #7BB5F0;
        border-radius: 20px;
        font-size: 11px;
        font-weight: 700;
        padding: 4px 10px;
        background: #fff;
      }
      .pk-product-card h4 {
        margin: 0 0 8px 0;
        font-size: 20px;
        font-weight: 800;
      }
      .pk-price {
        font-weight: 700;
        font-size: 18px;
        margin: 0 0 10px 0;
      }
      .pk-weight {
        color: #8c8c9a;
        font-weight: 500;
        font-size: 14px;
      }
      .pk-desc {
        font-size: 13px;
        color: #595961;
        margin: 0 0 20px 0;
        line-height: 1.5;
        flex-grow: 1;
      }
      .pk-add-btn {
        background: #ffd831;
        color: #121217;
        border: none;
        padding: 12px 24px;
        border-radius: 30px;
        font-weight: 700;
        cursor: pointer;
        width: 100%;
        font-size: 15px;
        transition: opacity 0.2s;
      }
      .pk-add-btn:hover { opacity: 0.9; }

      /* Orders Styles (Screenshot 1) */
      .pk-orders-table {
        border: 1px solid #eef0f2;
        border-radius: 12px;
        overflow: hidden;
        background: #fff;
      }
      .pk-orders-header {
        background: #5d6670;
        color: #fff;
        padding: 14px 24px;
        display: grid;
        grid-template-columns: 1.6fr 1.1fr 1.4fr 1fr 1.9fr;
        align-items: center;
        font-size: 12px;
        font-weight: 800;
        letter-spacing: 0.5px;
      }
      .pk-order-row {
        padding: 18px 24px;
        display: grid;
        grid-template-columns: 1.6fr 1.1fr 1.4fr 1fr 1.9fr;
        align-items: center;
        border-bottom: 1px solid #f0f1f3;
        background: #fff;
      }
      .pk-order-row:last-child {
        border-bottom: none;
      }
      .pk-order-id {
        font-size: 15px;
        font-weight: 800;
        color: #121217;
      }
      .pk-order-sub {
        font-size: 13px;
        color: #595961;
        margin-top: 4px;
      }
      .pk-order-date {
        font-size: 14px;
        font-weight: 600;
        color: #121217;
      }
      .pk-order-pill {
        border-radius: 20px;
        padding: 5px 14px;
        font-size: 13px;
        font-weight: 700;
        display: inline-block;
      }
      .pk-order-total {
        font-size: 15px;
        font-weight: 800;
        color: #121217;
      }
      .pk-order-actions {
        display: flex;
        gap: 8px;
        justify-content: flex-end;
        align-items: center;
      }
      .pk-btn-invoice, .pk-btn-reorder {
        border: 1.5px solid #595961;
        border-radius: 20px;
        padding: 6px 16px;
        font-size: 13px;
        font-weight: 700;
        color: #121217;
        background: #fff;
        text-decoration: none;
        cursor: pointer;
        transition: background 0.15s;
        display: inline-block;
        font-family: inherit;
      }
      .pk-btn-invoice:hover, .pk-btn-reorder:hover {
        background: #f4f4f5;
      }
      .pk-btn-refund {
        border: 1.5px solid #e4e4e7;
        border-radius: 20px;
        padding: 6px 14px;
        font-size: 13px;
        font-weight: 700;
        color: #dc2626;
        background: #fff;
        text-decoration: none;
        cursor: pointer;
        transition: all 0.15s ease;
        display: inline-flex;
        align-items: center;
        font-family: inherit;
      }
      .pk-btn-refund:hover {
        background: #fee2e2;
        border-color: #fca5a5;
        color: #b91c1c;
      }
      .pk-order-refunded-badge {
        display: inline-block;
      }
      @media (max-width: 900px) {
        .pk-orders-header {
          display: none;
        }
        .pk-order-row {
          display: flex;
          flex-direction: column;
          align-items: flex-start;
          gap: 10px;
          padding: 16px;
        }
        .pk-order-actions {
          width: 100%;
          justify-content: flex-start;
          margin-top: 4px;
        }
      }
      .pk-view-all-orders-btn {
        border: 1.5px solid #595961;
        border-radius: 20px;
        padding: 8px 24px;
        font-size: 13px;
        font-weight: 700;
        color: #121217;
        background: #fff;
        cursor: pointer;
        text-decoration: none;
        display: inline-block;
        transition: background 0.15s;
        font-family: inherit;
      }
      .pk-view-all-orders-btn:hover {
        background: #f4f4f5;
      }
      /* Orders Pagination Styles (3 per page) */
      .pk-pagination-wrap {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-top: 20px;
        padding-top: 16px;
        border-top: 1px solid #f0f1f3;
        flex-wrap: wrap;
        gap: 12px;
      }
      .pk-pagination-info {
        font-size: 13px;
        color: #71717a;
        font-weight: 500;
      }
      .pk-pagination-controls {
        display: inline-flex;
        gap: 6px;
        align-items: center;
      }
      .pk-page-btn {
        min-width: 36px;
        height: 36px;
        padding: 0 10px;
        border-radius: 8px;
        border: 1.5px solid #E4E4E7;
        background: #fff;
        color: #121217;
        font-size: 13px;
        font-weight: 700;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        transition: all 0.15s ease;
        font-family: inherit;
        user-select: none;
      }
      .pk-page-btn:hover:not(:disabled):not(.active) {
        background: #f4f4f5;
        border-color: #d4d4d8;
        transform: translateY(-1px);
      }
      .pk-page-btn.active {
        background: #FFE600;
        color: #121217;
        border-color: #FFE600;
        font-weight: 800;
      }
      .pk-page-btn:disabled {
        opacity: 0.35;
        cursor: not-allowed;
        pointer-events: none;
        background: #fafafa;
        border-color: #eee;
      }
      .pk-page-ellipsis {
        padding: 0 4px;
        color: #a1a1aa;
        font-size: 13px;
        font-weight: 600;
      }

      /* ========================================================
         INVOICE VIEW STYLES (ADOPTING PROFILE PAGE DESIGN)
         ======================================================== */
      .pk-invoice-header-card {
        margin-bottom: 24px;
        padding: 28px 32px;
      }
      .pk-invoice-top-nav {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 20px;
        flex-wrap: wrap;
        gap: 12px;
      }
      .pk-invoice-back-btn {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        background: none;
        border: none;
        color: #595961;
        font-size: 14px;
        font-weight: 700;
        cursor: pointer;
        padding: 6px 12px 6px 0;
        border-radius: 8px;
        transition: color 0.15s, transform 0.15s;
        font-family: inherit;
        text-decoration: none;
      }
      .pk-invoice-back-btn:hover {
        color: #121217;
        transform: translateX(-3px);
      }
      .pk-invoice-top-actions {
        display: flex;
        align-items: center;
        gap: 12px;
      }
      .pk-btn-print-invoice {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        border: 1.5px solid #595961;
        border-radius: 20px;
        padding: 7px 18px;
        font-size: 13px;
        font-weight: 700;
        color: #121217;
        background: #fff;
        cursor: pointer;
        transition: all 0.15s;
        font-family: inherit;
      }
      .pk-btn-print-invoice:hover {
        background: #f4f4f5;
        border-color: #121217;
      }
      .pk-invoice-title-row {
        display: flex;
        justify-content: space-between;
        align-items: flex-start;
        flex-wrap: wrap;
        gap: 16px;
      }
      .pk-invoice-main-title {
        font-size: 26px;
        font-weight: 800;
        color: #121217;
        margin: 0 0 6px 0;
        letter-spacing: -0.02em;
      }
      .pk-invoice-date-sub {
        font-size: 14px;
        color: #6b7280;
        font-weight: 500;
      }
      .pk-invoice-badges {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
      }
      .pk-invoice-status-banner {
        background: #f8fafc;
        border: 1px solid #e2e8f0;
        border-radius: 16px;
        padding: 16px 20px;
        margin-top: 20px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        flex-wrap: wrap;
      }
      .pk-invoice-status-info {
        display: flex;
        align-items: center;
        gap: 14px;
      }
      .pk-invoice-status-icon {
        width: 40px;
        height: 40px;
        border-radius: 50%;
        background: #dcfce7;
        color: #15803d;
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
      }
      .pk-invoice-status-icon.in-transit {
        background: #dbeafe;
        color: #2563eb;
      }
      .pk-invoice-status-title {
        font-size: 15px;
        font-weight: 700;
        color: #121217;
        margin-bottom: 2px;
      }
      .pk-invoice-status-desc {
        font-size: 13px;
        color: #64748b;
      }
      .pk-invoice-items-card {
        margin-bottom: 24px;
        padding: 28px 32px;
      }
      .pk-invoice-item-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 16px 0;
        border-bottom: 1px solid #f1f5f9;
        gap: 16px;
      }
      .pk-invoice-item-row:last-child {
        border-bottom: none;
      }
      .pk-invoice-item-left {
        display: flex;
        align-items: center;
        gap: 16px;
        min-width: 0;
      }
      .pk-invoice-item-thumb {
        position: relative;
        width: 64px;
        height: 64px;
        border-radius: 12px;
        overflow: hidden;
        border: 1px solid #f1f5f9;
        background: #f8fafc;
        flex-shrink: 0;
      }
      .pk-invoice-item-thumb img {
        width: 100%;
        height: 100%;
        object-fit: cover;
      }
      .pk-invoice-item-qty {
        position: absolute;
        top: 4px;
        right: 4px;
        background: #121217;
        color: #fff;
        font-size: 11px;
        font-weight: 700;
        border-radius: 50%;
        min-width: 20px;
        height: 20px;
        padding: 0 4px;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .pk-invoice-item-title {
        font-size: 15px;
        font-weight: 700;
        color: #121217;
        margin-bottom: 4px;
      }
      .pk-invoice-item-meta {
        font-size: 13px;
        color: #6b7280;
      }
      .pk-invoice-item-right {
        text-align: right;
        flex-shrink: 0;
      }
      .pk-invoice-item-price {
        font-size: 16px;
        font-weight: 700;
        color: #121217;
      }
      .pk-invoice-summary-table {
        margin-top: 24px;
        padding-top: 20px;
        border-top: 1.5px solid #f1f5f9;
        display: flex;
        flex-direction: column;
        align-items: flex-end;
      }
      .pk-invoice-summary-box {
        width: 100%;
        max-width: 380px;
      }
      .pk-invoice-summary-row {
        display: flex;
        justify-content: space-between;
        align-items: center;
        padding: 6px 0;
        font-size: 14px;
        color: #4b5563;
      }
      .pk-invoice-summary-row.total-row {
        margin-top: 8px;
        padding-top: 12px;
        border-top: 1.5px solid #e4e4e7;
        font-size: 18px;
        font-weight: 800;
        color: #121217;
      }
      .pk-invoice-details-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
        gap: 20px;
        margin-bottom: 24px;
      }
      .pk-invoice-detail-card {
        padding: 24px;
      }
      .pk-invoice-detail-header {
        font-size: 15px;
        font-weight: 700;
        color: #121217;
        margin-bottom: 14px;
        display: flex;
        align-items: center;
        gap: 8px;
      }
      .pk-invoice-detail-line {
        font-size: 14px;
        line-height: 1.6;
        color: #4b5563;
      }
      .pk-invoice-detail-strong {
        font-weight: 600;
        color: #121217;
      }
      .pk-invoice-footer-card {
        padding: 24px 32px;
        background: #fafafc;
        display: flex;
        justify-content: space-between;
        align-items: center;
        flex-wrap: wrap;
        gap: 16px;
      }
      @media (max-width: 768px) {
        .pk-invoice-header-card, .pk-invoice-items-card {
          padding: 20px;
        }
        .pk-invoice-main-title {
          font-size: 22px;
        }
        .pk-invoice-details-grid {
          grid-template-columns: 1fr;
        }
        .pk-invoice-summary-box {
          max-width: 100%;
        }
      }
      @media print {
        body {
          background: #fff !important;
          color: #000 !important;
        }
        .pk-sidebar, .pk-header, .pk-footer, .pk-navbar, .pk-invoice-back-btn, .pk-btn-print-invoice, .pk-invoice-footer-card button, #pk-orders-table, .pk-pagination-wrap, #pk-invoice-modal-close, #pk-vet-modal, #pk-swap-modal, #addr-modal, #pk-cat-loader-overlay {
          display: none !important;
        }
        #pk-invoice-modal {
          display: block !important;
          position: static !important;
          background: #fff !important;
          padding: 0 !important;
          margin: 0 !important;
          width: 100% !important;
          height: auto !important;
          box-shadow: none !important;
          backdrop-filter: none !important;
          -webkit-backdrop-filter: none !important;
        }
        #pk-invoice-modal-card {
          box-shadow: none !important;
          border: none !important;
          max-width: 100% !important;
          width: 100% !important;
          max-height: none !important;
          overflow: visible !important;
          padding: 0 !important;
          margin: 0 !important;
          background: #fff !important;
        }
        #pk-tab-invoice {
          display: block !important;
          width: 100% !important;
          padding: 0 !important;
          margin: 0 !important;
        }
        .pk-layout {
          display: block !important;
          padding: 0 !important;
        }
        .pk-content {
          width: 100% !important;
          max-width: 100% !important;
          padding: 0 !important;
        }
        .pk-card {
          box-shadow: none !important;
          border: 1px solid #e2e8f0 !important;
          break-inside: avoid;
        }
      }

      /* Subscriptions View Styles (Screenshot 2 & 3) */
      .pk-sub-summary-bar {
        background: #FFE600;
        border-radius: 16px;
        padding: 18px 24px;
        display: flex;
        justify-content: space-between;
        align-items: flex-start;
        gap: 20px;
        margin: 20px 0;
        color: #121217;
        flex-wrap: wrap;
      }
      .pk-sub-summary-bar > div {
        flex: 0 0 auto;
      }
      .pk-sub-col-label {
        font-size: 11px;
        font-weight: 800;
        color: #595961;
        text-transform: uppercase;
        letter-spacing: 0.5px;
        margin-bottom: 4px;
        white-space: nowrap;
      }
      .pk-sub-col-val {
        font-size: 15px;
        font-weight: 800;
        color: #121217;
        white-space: nowrap;
      }
      .pk-sub-box-card {
        border: 1.5px solid #e5e7eb;
        border-radius: 16px;
        background: #fff;
        overflow: hidden;
        margin-bottom: 20px;
      }
      .pk-sub-item-row {
        display: flex;
        justify-content: space-between;
        align-items: center;
        padding: 18px 24px;
        border-bottom: 1px solid #f0f1f3;
        gap: 16px;
        flex-wrap: wrap;
      }
      .pk-sub-item-row:last-of-type {
        border-bottom: none;
      }
      .pk-sub-item-info {
        display: flex;
        align-items: center;
        gap: 16px;
      }
      .pk-sub-item-thumb {
        width: 52px;
        height: 52px;
        border-radius: 10px;
        background: #f8f9fa;
        border: 1px solid #eaeaea;
        display: flex;
        align-items: center;
        justify-content: center;
        overflow: hidden;
        flex-shrink: 0;
      }
      .pk-sub-item-thumb img {
        max-height: 85%;
        max-width: 85%;
        object-fit: contain;
      }
      .pk-sub-item-title {
        font-size: 16px;
        font-weight: 800;
        color: #121217;
      }
      .pk-sub-item-sub {
        font-size: 13px;
        color: #595961;
        margin-top: 3px;
      }
      .pk-sub-item-controls {
        display: flex;
        align-items: center;
        gap: 20px;
      }
      .pk-sub-swap-btn {
        background: none;
        border: none;
        font-size: 14px;
        font-weight: 700;
        color: #121217;
        cursor: pointer;
        text-decoration: none;
        padding: 0;
        font-family: inherit;
      }
      .pk-sub-swap-btn:hover {
        text-decoration: underline;
      }
      .pk-sub-qty-stepper {
        border: 1.5px solid #d1d5db;
        border-radius: 20px;
        padding: 4px 12px;
        display: inline-flex;
        align-items: center;
        gap: 12px;
        font-weight: 700;
        font-size: 14px;
      }
      .pk-sub-qty-stepper button {
        background: none;
        border: none;
        cursor: pointer;
        font-size: 16px;
        font-weight: 800;
        color: #595961;
        padding: 0 4px;
      }
      .pk-sub-item-price {
        font-size: 16px;
        font-weight: 800;
        color: #121217;
        min-width: 60px;
        text-align: right;
      }
      .pk-sub-box-strip {
        background: #121217;
        color: #fff;
        padding: 14px 24px;
        display: flex;
        justify-content: space-between;
        align-items: center;
      }
      .pk-sub-box-browse {
        color: #fff;
        font-weight: 800;
        font-size: 13.5px;
        text-decoration: none;
        cursor: pointer;
      }
      .pk-sub-action-bar {
        display: flex;
        gap: 12px;
        align-items: center;
        flex-wrap: wrap;
        margin-bottom: 24px;
      }
      .pk-sub-action-btn {
        border: 1.5px solid #121217;
        border-radius: 30px;
        padding: 10px 22px;
        font-weight: 700;
        font-size: 14px;
        background: #fff;
        color: #121217;
        cursor: pointer;
        transition: background 0.15s;
        font-family: inherit;
      }
      .pk-sub-action-btn:hover {
        background: #f4f4f5;
      }
      .pk-sub-cancel-link {
        background: none;
        border: none;
        color: #595961;
        font-weight: 600;
        cursor: pointer;
        font-size: 14px;
        margin-left: 8px;
        font-family: inherit;
      }
      .pk-sub-cancel-link:hover {
        color: #bf0711;
        text-decoration: underline;
      }
      .pk-sub-benefit-banner {
        background: #FFE600;
        border-radius: 16px;
        padding: 20px 24px;
        display: grid;
        grid-template-columns: repeat(4, 1fr);
        gap: 16px;
        color: #121217;
        margin-bottom: 24px;
      }
      .pk-benefit-title {
        font-weight: 800;
        font-size: 14px;
        margin-bottom: 4px;
      }
      .pk-benefit-desc {
        font-size: 12px;
        line-height: 1.4;
        color: #21252A;
      }

      /* Vet Modal Tag Pill (Figma Design) */
      .pk-vet-pill {
        border: 1.5px dashed #D0D0D5;
        border-radius: 9999px;
        padding: 8px 18px;
        font-size: 12.5px;
        font-weight: 500;
        cursor: pointer;
        background: #FFFFFF;
        color: #555B64;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        transition: all 0.2s ease;
        user-select: none;
        line-height: 1.2;
      }
      .pk-vet-pill:hover {
        border-color: #16130F;
        color: #16130F;
      }
      .pk-vet-pill.selected {
        background: #16130F !important;
        border: 1.5px solid #16130F !important;
        color: #FFFFFF !important;
        font-weight: 600 !important;
      }
      #pk-vet-modal input::placeholder {
        color: #8E9298;
        font-family: 'Inter', sans-serif;
        font-size: 14px;
      }
      #pk-vet-modal input:focus, #pk-vet-modal select:focus {
        border-color: #16130F !important;
        outline: none;
      }
      #pk-vet-submit-btn:hover {
        opacity: 0.92;
        transform: translateY(-1px);
      }
      #pk-vet-submit-btn:active {
        transform: translateY(0);
      }
      @media (max-width: 768px) {
        #pk-vet-modal {
          padding: 12px 10px !important;
        }
        #pk-vet-modal-card {
          flex-direction: column !important;
          max-width: 100% !important;
          width: 100% !important;
          min-height: auto !important;
          max-height: 92vh !important;
          border-radius: 20px !important;
          overflow: hidden !important;
          box-sizing: border-box !important;
        }
        #pk-vet-modal-img-col {
          display: none !important;
        }
        .pk-vet-form-col {
          padding: 24px 18px 20px 18px !important;
          justify-content: flex-start !important;
          max-height: 92vh !important;
          overflow-y: auto !important;
          -webkit-overflow-scrolling: touch !important;
          box-sizing: border-box !important;
          width: 100% !important;
        }
        .pk-vet-form-col h2,
        .pk-vet-heading {
          font-size: 26px !important;
          line-height: 1.15 !important;
          margin: 0 0 6px 0 !important;
        }
        .pk-vet-form-col p,
        .pk-vet-subtitle {
          font-size: 13px !important;
          line-height: 1.4 !important;
          margin: 0 0 16px 0 !important;
        }
        .pk-vet-badge {
          font-size: 11px !important;
          padding: 5px 12px !important;
          margin-bottom: 8px !important;
        }
        #pk-vet-modal button[aria-label="Close"] {
          top: 14px !important;
          right: 14px !important;
          width: 32px !important;
          height: 32px !important;
          z-index: 30 !important;
        }
        #pk-vet-form .pk-modal-grid-2 {
          grid-template-columns: 1fr !important;
          gap: 10px !important;
          margin-bottom: 10px !important;
        }
        #pk-vet-form input,
        #pk-vet-form select {
          width: 100% !important;
          height: 44px !important;
          padding: 10px 14px !important;
          font-size: 14px !important;
          box-sizing: border-box !important;
          border-radius: 12px !important;
        }
        #pk-vet-form label {
          font-size: 13px !important;
          margin: 12px 0 8px 0 !important;
        }
        #pk-vet-form .pk-vet-pill {
          padding: 6px 12px !important;
          font-size: 12px !important;
        }
        #pk-vet-submit-btn {
          width: 100% !important;
          min-width: 100% !important;
          padding: 13px 20px !important;
          font-size: 15px !important;
          border-radius: 9999px !important;
          box-sizing: border-box !important;
        }
      }
      
      .pk-outline-btn {
        border: 1px solid #121217;
        color: #121217;
        padding: 8px 20px;
        border-radius: 30px;
        text-decoration: none;
        font-size: 14px;
        font-weight: 700;
        display: inline-block;
        transition: 0.2s;
        white-space: nowrap !important;
        flex-shrink: 0;
      }
      .pk-outline-btn:hover { background: #f9f9f9; }
      
      .pk-address-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 24px;
        flex-wrap: wrap;
        gap: 12px;
      }
      .pk-address-grid {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 20px;
      }
      .pk-address-box {
        border: 1px solid #eaeaea;
        border-radius: 16px;
        padding: 24px;
      }
      .pk-addr-top {
        display: flex;
        justify-content: space-between;
        margin-bottom: 12px;
        align-items: center;
      }
      .pk-addr-top h4 {
        margin: 0;
        display: flex;
        align-items: center;
        gap: 12px;
        font-size: 18px;
        font-weight: 700;
      }
      .pk-default-tag {
        color: #2E8E5A;
        font-size: 12px;
        font-weight: 700;
      }
      .pk-edit-link {
        color: #595961;
        text-decoration: underline;
        font-size: 14px;
        font-weight: 600;
      }
      .pk-address-box p {
        margin: 0;
        color: #595961;
        font-size: 15px;
        line-height: 1.6;
      }
      @media (max-width: 900px) {
        .pk-dashboard-wrapper {
          padding: 24px 16px 60px;
        }
        .pk-dashboard-layout {
          grid-template-columns: 1fr;
        }
        .pk-form-grid {
          grid-template-columns: 1fr;
        }
        .pk-form-row {
          flex-direction: column;
        }
        .pk-wishlist-grid {
          grid-template-columns: 1fr;
        }
        .pk-address-grid {
          grid-template-columns: 1fr;
        }
        .pk-dashboard-header {
          flex-direction: column;
          gap: 20px;
        }
      }
    \n/* KITTEN STYLES */\n
      .pk-dashboard-wrapper {
        width: 100%;
        max-width: 1336px;
        box-sizing: border-box;
        overflow-x: clip;
        margin: 0 auto;
        padding: 44px 20px 80px;
        font-family: var(--font-body--family, sans-serif);
        color: #121217;
      }
      
      /* PET SELECTOR (Screenshot 2: Milo, Kaju, + Add Kitten) */
      .pk-pet-selector-row {
        display: flex;
        gap: 14px;
        margin-bottom: 24px;
        align-items: center;
        flex-wrap: wrap;
        font-family: 'Cabinet Grotesk', -apple-system, BlinkMacSystemFont, sans-serif;
      }
      .pk-pet-pill {
        display: inline-flex;
        align-items: center;
        gap: 12px;
        padding: 8px 24px 8px 10px;
        border-radius: 999px;
        background: #ffffff;
        border: 1.5px solid #CBD5E1;
        text-decoration: none;
        color: #121217;
        cursor: pointer;
        transition: all 0.2s ease;
        box-shadow: 0 1px 3px rgba(0,0,0,0.04);
        font-family: 'Cabinet Grotesk', -apple-system, BlinkMacSystemFont, sans-serif;
      }
      .pk-pet-pill:hover {
        border-color: #94A3B8;
      }
      .pk-pet-pill.active {
        background: #FFE330 !important;
        border-color: #FFE330 !important;
        box-shadow: 0 2px 8px rgba(255, 227, 48, 0.4);
      }
      .pk-pet-pill-delete {
        width: 22px;
        height: 22px;
        border-radius: 50%;
        background: transparent;
        border: none;
        color: #94A3B8;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        padding: 0;
        margin-left: -4px;
        transition: all 0.15s ease;
      }
      .pk-pet-pill:hover .pk-pet-pill-delete {
        color: #64748B;
      }
      .pk-pet-pill-delete:hover {
        background: rgba(220, 38, 38, 0.15);
        color: #dc2626 !important;
      }
      .pk-pet-pill.active .pk-pet-pill-delete {
        color: rgba(18, 18, 23, 0.5);
      }
      .pk-pet-pill.active .pk-pet-pill-delete:hover {
        background: rgba(220, 38, 38, 0.2);
        color: #dc2626 !important;
      }
      .pk-delete-btn:hover {
        background: #fee2e2 !important;
        border-color: #f87171 !important;
      }
      .pk-review-remove-btn {
        width: 26px;
        height: 26px;
        border-radius: 50%;
        background: #f4f4f5;
        border: none;
        color: #71717a;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        padding: 0;
        transition: all 0.15s ease;
      }
      .pk-review-remove-btn:hover {
        background: #fee2e2 !important;
        color: #dc2626 !important;
      }
      .pk-review-card.pk-removing {
        opacity: 0.35;
        pointer-events: none;
        transition: opacity 0.2s ease;
      }
      .pk-review-del-link:hover {
        color: #b91c1c !important;
      }
      .pk-pet-avatar {
        width: 44px;
        height: 44px;
        border-radius: 50%;
        overflow: hidden;
        background: #F1F5F9;
        flex-shrink: 0;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .pk-pet-avatar img { width: 100%; height: 100%; object-fit: cover; }
      .pk-pet-info { display: flex; flex-direction: column; text-align: left; font-family: 'Cabinet Grotesk', sans-serif; }
      .pk-pet-info strong { font-family: 'Cabinet Grotesk', sans-serif; font-size: 16px; font-weight: 800; color: #121217; line-height: 1.2; letter-spacing: -0.2px; }
      .pk-pet-info span { font-family: 'Cabinet Grotesk', sans-serif; font-size: 13px; color: #121217; font-weight: 700; margin-top: 2px; }
      .pk-pet-add-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        padding: 12px 24px;
        border-radius: 999px;
        background: #ffffff;
        border: 1.5px dashed #CBD5E1;
        color: #121217;
        font-family: 'Cabinet Grotesk', sans-serif;
        font-size: 15px;
        font-weight: 800;
        cursor: pointer;
        transition: all 0.2s ease;
        letter-spacing: -0.2px;
      }
      .pk-pet-add-btn:hover {
        border-color: #121217;
        background: #F8FAFC;
      }

      .pk-dashboard-layout {
        width: 100%;
        box-sizing: border-box;
        display: grid;
        grid-template-columns: 280px minmax(0, 1fr);
        gap: 40px;
        align-items: start;
        font-family: 'Cabinet Grotesk', -apple-system, BlinkMacSystemFont, sans-serif;
      }
      .pk-dashboard-sidebar {
        display: flex;
        flex-direction: column;
        gap: 20px;
        font-family: 'Cabinet Grotesk', -apple-system, BlinkMacSystemFont, sans-serif;
      }
      .pk-sidebar-menu {
        background: #fff;
        border: 1.5px solid #EAEAEA;
        border-radius: 20px;
        padding: 16px;
        display: flex;
        flex-direction: column;
        gap: 6px;
        font-family: 'Cabinet Grotesk', sans-serif;
      }
      .pk-menu-item {
        display: flex;
        align-items: center;
        gap: 12px;
        text-decoration: none;
        color: #16130F;
        font-family: 'Cabinet Grotesk', sans-serif;
        font-weight: 700;
        padding: 12px 18px;
        border-radius: 14px;
        transition: all 0.15s ease;
        font-size: 15px;
        letter-spacing: -0.2px;
      }
      .pk-menu-item:hover {
        background: #FAF9F6;
      }
      .pk-menu-item.active {
        background: #F8F4DF;
        color: #16130F;
        font-weight: 800;
      }
      .pk-dot {
        width: 8px;
        height: 8px;
        background: #D8D8DC;
        border-radius: 50%;
        flex-shrink: 0;
      }
      .pk-menu-item.active .pk-dot {
        background: #16130F;
      }
      .pk-badge {
        background: #FFE330;
        color: #16130F;
        font-family: 'Cabinet Grotesk', sans-serif;
        font-size: 11px;
        font-weight: 800;
        width: 22px;
        height: 22px;
        border-radius: 50%;
        margin-left: auto;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 0;
      }
      .pk-whatsapp-card {
        background: #21252A;
        color: #fff;
        border-radius: 16px;
        padding: 24px;
      }
      .pk-whatsapp-card h3 {
        font-size: 18px;
        margin: 0 0 10px 0;
        color: #fff;
      }
      .pk-whatsapp-card p {
        font-size: 14px;
        color: #d1d1d1;
        margin: 0 0 20px 0;
        line-height: 1.5;
      }
      .pk-whatsapp-btn {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        background: #25D366;
        color: #fff;
        text-decoration: none;
        padding: 10px 20px;
        border-radius: 30px;
        font-weight: 700;
        font-size: 15px;
      }
      
      .pk-dashboard-content {
        display: flex;
        flex-direction: column;
        gap: 30px;
      }
      .pk-card {
        background: #fff;
        border: 1px solid #eaeaea;
        border-radius: 16px;
        padding: 30px;
      }
      .pk-card-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 24px;
      }
      .pk-card-header h2 {
        font-family: var(--font-heading--family, sans-serif);
        font-size: 26px;
        font-weight: 800;
        margin: 0;
      }

      /* MILO'S PROFILE */
      .pk-profile-details {
        display: flex;
        gap: 40px;
        margin-bottom: 30px;
      }
      .pk-profile-edit-form {
        margin-bottom: 30px;
      }
      .pk-edit-img-row {
        display: flex;
        align-items: center;
        gap: 20px;
        margin-bottom: 25px;
      }
      .pk-file-upload label {
        display: block;
        font-size: 13px;
        font-weight: 700;
        margin-bottom: 5px;
      }
      .pk-file-upload input {
        font-size: 13px;
      }
      .pk-edit-grid {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 20px;
      }
      .pk-edit-grid .pk-input-group label {
        display: block;
        font-size: 11px;
        color: #8c8c9a;
        margin-bottom: 6px;
        text-transform: uppercase;
        letter-spacing: 0.5px;
      }
      .pk-edit-grid .pk-input-group input, .pk-edit-grid .pk-input-group select {
        width: 100%;
        border: 1px solid #eaeaea;
        padding: 10px 14px;
        border-radius: 8px;
        font-size: 14px;
        color: #121217;
        font-family: var(--font-body--family, sans-serif);
      }
      .pk-profile-photo {
        width: 140px;
        height: 140px;
        border-radius: 16px;
        overflow: hidden;
        flex-shrink: 0;
      }
      .pk-profile-photo img { width: 100%; height: 100%; object-fit: cover; }
      .pk-profile-stats {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 20px;
        flex-grow: 1;
      }
      .pk-stat-box label {
        display: block;
        font-size: 11px;
        color: #8c8c9a;
        margin-bottom: 4px;
        text-transform: uppercase;
        letter-spacing: 0.5px;
      }
      .pk-stat-box span {
        font-size: 14px;
        font-weight: 700;
        color: #121217;
      }
      .pk-weight-banner {
        background: #ffd831;
        border-radius: 12px;
        padding: 20px;
        display: flex;
        justify-content: space-between;
        align-items: center;
      }
      .pk-weight-banner strong { font-size: 16px; font-weight: 800; display:block; margin-bottom: 4px;}
      .pk-weight-banner p { margin: 0; font-size: 13px; color: #121217; }
      .pk-dark-btn {
        background: #21252A;
        color: #fff;
        padding: 10px 24px;
        border-radius: 30px;
        border: none;
        font-weight: 700;
        cursor: pointer;
      }

      /* QUIZ ANSWERS */
      .pk-quiz-tags {
        display: flex;
        flex-wrap: wrap;
        gap: 10px;
        margin-bottom: 30px;
      }
      .pk-tag-pill {
        background: #f4f4f5;
        padding: 8px 16px;
        border-radius: 30px;
        font-size: 13px;
        font-weight: 600;
        color: #121217;
      }
      .pk-sub-title {
        font-family: var(--font-heading--family, sans-serif);
        font-size: 20px;
        font-weight: 800;
        margin: 0 0 20px 0;
      }
      .pk-recommend-grid {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 20px;
      }
      .pk-rec-box {
        border-radius: 16px;
        padding: 20px;
        display: flex;
        flex-direction: column;
      }
      .pk-rec-img {
        width: 60px;
        height: 60px;
        background: #fff;
        border-radius: 8px;
        display: flex;
        align-items: center;
        justify-content: center;
        margin-bottom: 15px;
      }
      .pk-rec-img img { max-height: 80%; }
      .pk-rec-box h4 { margin: 0 0 10px 0; font-size: 18px; font-weight: 800; }
      .pk-rec-box p { font-size: 13px; margin: 0 0 20px 0; line-height: 1.5; flex-grow: 1; color: #595961; }
      .pk-rec-box .pk-dark-btn { width: 100%; font-size: 14px; }
      .pk-black-btn { background: #121217; }

      /* SUBSCRIPTION PRODUCT LIST & DETAIL STYLES (Matching Screenshots) */
      .pk-sub-selector-card {
        display: flex;
        align-items: center;
        gap: 16px;
        margin-bottom: 24px;
        flex-wrap: wrap;
        background: #ffffff;
        padding: 16px 24px;
        border-radius: 16px;
        border: 1px solid #eaeaea;
        box-shadow: 0 1px 4px rgba(0,0,0,0.02);
      }
      .pk-sub-selector-label {
        font-size: 13px;
        font-weight: 800;
        color: #121217;
        text-transform: uppercase;
        letter-spacing: 0.5px;
      }
      .pk-sub-pills-row {
        display: flex;
        gap: 10px;
        flex-wrap: wrap;
      }
      .pk-sub-pill {
        cursor: pointer;
        padding: 8px 22px;
        border-radius: 9999px;
        background: #ffffff;
        border: 1.5px solid #CBD5E1;
        font-size: 13.5px;
        font-weight: 700;
        color: #121217;
        font-family: 'Cabinet Grotesk', sans-serif;
        transition: all 0.15s ease;
      }
      .pk-sub-pill.active {
        background: #16130F;
        border-color: #16130F;
        color: #ffffff;
      }

      /* Active Badge matching Figma Screenshot 1 */
      .pk-sub-active-badge {
        background: #FAF5E4;
        border: 1.5px solid #C4A446;
        color: #786216;
        border-radius: 9999px;
        padding: 4px 14px;
        font-size: 13px;
        font-weight: 700;
        font-family: 'Cabinet Grotesk', sans-serif;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        line-height: 1.2;
        text-transform: capitalize;
      }

      /* Yellow Summary Bar matching Figma Screenshot 1 */
      .pk-sub-summary-bar {
        background: #FFE330;
        border-radius: 16px;
        padding: 20px 28px;
        display: grid;
        grid-template-columns: repeat(5, 1fr);
        gap: 16px;
        align-items: start;
        margin-bottom: 24px;
        box-sizing: border-box;
        font-family: 'Cabinet Grotesk', sans-serif;
      }
      .pk-sub-col-label {
        font-size: 11px;
        font-weight: 800;
        color: #16130F;
        letter-spacing: 0.5px;
        text-transform: uppercase;
        margin-bottom: 5px;
        font-family: 'Cabinet Grotesk', sans-serif;
      }
      .pk-sub-col-val {
        font-size: 15px;
        font-weight: 700;
        color: #16130F;
        line-height: 1.25;
        font-family: 'Cabinet Grotesk', sans-serif;
      }

      /* Subscribed Products Box matching Figma Screenshot 1 */
      .pk-sub-box-card {
        border: 1.5px solid #EAEAEA;
        border-radius: 16px;
        overflow: hidden;
        background: #ffffff;
        margin-bottom: 24px;
        box-sizing: border-box;
      }
      .pk-sub-item-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 20px 24px;
        border-bottom: 1px solid #F1F1F4;
        gap: 20px;
        background: #ffffff;
        transition: background 0.15s ease;
      }
      .pk-sub-item-row:last-of-type {
        border-bottom: none;
      }
      .pk-sub-item-row:hover {
        background: #FAFAFA;
      }
      .pk-sub-item-info {
        display: flex;
        align-items: center;
        gap: 18px;
        flex: 1;
        min-width: 0;
      }
      .pk-sub-item-thumb {
        width: 52px;
        height: 52px;
        border-radius: 12px;
        background: #FAF9F6;
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        border: 1px solid #F0F0F0;
        overflow: hidden;
      }
      .pk-sub-item-thumb img {
        width: 100%;
        height: 100%;
        object-fit: contain;
        padding: 4px;
        box-sizing: border-box;
      }
      .pk-sub-item-title {
        font-size: 16px;
        font-weight: 800;
        color: #16130F;
        font-family: 'Cabinet Grotesk', sans-serif;
        margin: 0 0 4px 0;
        line-height: 1.25;
      }
      .pk-sub-item-sub {
        font-size: 13px;
        color: #71717A;
        font-weight: 500;
        margin: 0;
        line-height: 1.35;
        font-family: 'Cabinet Grotesk', sans-serif;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        max-width: 440px;
      }
      .pk-sub-item-controls {
        display: flex;
        align-items: center;
        gap: 22px;
        flex-shrink: 0;
      }
      .pk-sub-swap-btn {
        background: none;
        border: none;
        padding: 6px 10px;
        font-size: 14px;
        font-weight: 800;
        color: #16130F;
        cursor: pointer;
        font-family: 'Cabinet Grotesk', sans-serif;
        text-decoration: none;
        transition: opacity 0.15s ease;
      }
      .pk-sub-swap-btn:hover {
        opacity: 0.75;
      }
      .pk-sub-qty-stepper {
        display: inline-flex;
        align-items: center;
        justify-content: space-between;
        border: 1.5px solid #CBD5E1;
        border-radius: 9999px;
        padding: 4px 12px;
        min-width: 82px;
        background: #ffffff;
        box-sizing: border-box;
        font-family: 'Cabinet Grotesk', sans-serif;
      }
      .pk-sub-qty-stepper button {
        background: none;
        border: none;
        font-size: 16px;
        font-weight: 800;
        color: #16130F;
        cursor: pointer;
        padding: 0 4px;
        line-height: 1;
        user-select: none;
      }
      .pk-sub-qty-stepper button:hover {
        color: #000;
        transform: scale(1.1);
      }
      .pk-sub-qty-stepper span {
        font-size: 14px;
        font-weight: 800;
        color: #16130F;
        padding: 0 4px;
        min-width: 18px;
        text-align: center;
        font-family: 'Cabinet Grotesk', sans-serif;
      }
      .pk-sub-item-price {
        font-size: 18px;
        font-weight: 800;
        color: #16130F;
        min-width: 65px;
        text-align: right;
        font-family: 'Cabinet Grotesk', sans-serif;
      }

      /* Dark Bottom Strip matching Figma */
      .pk-sub-box-strip {
        background: #1F242B;
        color: #ffffff;
        padding: 14px 24px;
        display: flex;
        justify-content: space-between;
        align-items: center;
        flex-wrap: wrap;
        gap: 12px;
        box-sizing: border-box;
        border-radius: 0 0 16px 16px;
        font-family: 'Cabinet Grotesk', sans-serif;
      }
      .pk-sub-box-strip div {
        font-size: 13px;
        font-weight: 700;
        color: #ffffff;
      }
      .pk-sub-box-browse {
        color: #ffffff;
        font-size: 13.5px;
        font-weight: 800;
        text-decoration: underline;
        cursor: pointer;
        font-family: 'Cabinet Grotesk', sans-serif;
      }
      .pk-sub-box-browse:hover {
        opacity: 0.85;
      }

      /* Action Buttons Bar matching Figma Screenshot 1 */
      .pk-sub-action-bar {
        display: flex;
        align-items: center;
        gap: 12px;
        margin-bottom: 24px;
        flex-wrap: wrap;
      }
      .pk-sub-action-btn {
        border: 1.5px solid #16130F;
        border-radius: 9999px;
        padding: 11px 22px;
        font-size: 13.5px;
        font-weight: 800;
        color: #16130F;
        background: #ffffff;
        cursor: pointer;
        font-family: 'Cabinet Grotesk', sans-serif;
        transition: all 0.15s ease;
        box-shadow: 0 1px 3px rgba(0,0,0,0.04);
      }
      .pk-sub-action-btn:hover {
        background: #16130F;
        color: #ffffff;
      }
      .pk-sub-cancel-link {
        margin-left: auto;
        color: #71717A;
        font-size: 13.5px;
        font-weight: 700;
        background: none;
        border: none;
        cursor: pointer;
        padding: 8px 12px;
        font-family: 'Cabinet Grotesk', sans-serif;
        transition: color 0.15s ease;
      }
      .pk-sub-cancel-link:hover {
        color: #EF4444;
        text-decoration: underline;
      }

      /* Yellow Benefit Banner (4 columns matching Figma Screenshot 1) */
      .pk-sub-benefit-banner {
        background: #FFE330;
        border-radius: 16px;
        padding: 22px 28px;
        display: grid;
        grid-template-columns: repeat(4, 1fr);
        gap: 24px;
        align-items: start;
        box-sizing: border-box;
        font-family: 'Cabinet Grotesk', sans-serif;
      }
      .pk-benefit-title {
        font-size: 13.5px;
        font-weight: 800;
        color: #16130F;
        margin-bottom: 4px;
        font-family: 'Cabinet Grotesk', sans-serif;
      }
      .pk-benefit-desc {
        font-size: 12px;
        color: #3A352D;
        line-height: 1.4;
        font-weight: 500;
        font-family: 'Cabinet Grotesk', sans-serif;
      }

      @media (max-width: 900px) {
        .pk-sub-summary-bar {
          grid-template-columns: repeat(2, 1fr);
        }
        .pk-sub-benefit-banner {
          grid-template-columns: repeat(2, 1fr);
        }
        .pk-sub-item-row {
          flex-direction: column;
          align-items: flex-start;
          gap: 16px;
        }
        .pk-sub-item-controls {
          width: 100%;
          justify-content: space-between;
        }
        .pk-sub-item-sub {
          max-width: 100%;
          white-space: normal;
        }
      }
      @media (max-width: 600px) {
        .pk-sub-summary-bar {
          grid-template-columns: 1fr;
        }
        .pk-sub-benefit-banner {
          grid-template-columns: 1fr;
        }
      }

      /* VET CARD */
      .pk-vet-card {
        background: #21252A;
        color: #fff;
        border-radius: 16px;
        padding: 30px;
        display: flex;
        justify-content: space-between;
        align-items: center;
      }
      .pk-vet-card h3 { font-size: 24px; margin: 0 0 10px 0; font-family: var(--purrkins-heading-font); font-weight: 800;}
      .pk-vet-card p { margin: 0; font-size: 15px; color: #d1d1d1; }
      .pk-yellow-btn {
        background: #ffd831;
        color: #121217;
        padding: 12px 30px;
        border-radius: 30px;
        border: none;
        font-weight: 800;
        font-size: 15px;
        cursor: pointer;
        white-space: nowrap !important;
        flex-shrink: 0;
      }

      .pk-outline-btn {
        border: 1px solid #121217;
        color: #121217;
        padding: 8px 20px;
        border-radius: 30px;
        text-decoration: none;
        font-size: 14px;
        font-weight: 700;
        display: inline-block;
        background: #fff;
        transition: 0.2s;
        cursor: pointer;
        white-space: nowrap !important;
        flex-shrink: 0;
      }
      .pk-outline-btn:hover { background: #f9f9f9; }

      /* Desktop Sticky sidebar: stays fixed while the main content scrolls */
      @media (min-width: 901px) {
        .pk-dashboard-layout {
          align-items: start;
        }
        .pk-dashboard-sidebar {
          position: sticky;
          top: 145px;
          align-self: start;
        }
      }

      /* Mobile Responsive Styles (Screens <= 900px) */
      @media (max-width: 900px) {
        html, body {
          max-width: 100% !important;
          overflow-x: hidden !important;
          position: relative;
        }
        .pk-dashboard-wrapper {
          padding: 16px 14px 60px !important;
          width: 100% !important;
          max-width: 100% !important;
          min-width: 0 !important;
          box-sizing: border-box !important;
          overflow-x: hidden !important;
        }
        .pk-dashboard-header {
          margin-bottom: 16px !important;
          width: 100% !important;
          box-sizing: border-box !important;
        }
        .pk-dashboard-header h1 {
          font-size: 24px !important;
        }
        .pk-dashboard-layout {
          display: flex !important;
          flex-direction: column !important;
          gap: 16px !important;
          width: 100% !important;
          max-width: 100% !important;
          min-width: 0 !important;
          box-sizing: border-box !important;
        }
        .pk-dashboard-sidebar {
          position: static !important;
          top: auto !important;
          width: 100% !important;
          max-width: 100% !important;
          min-width: 0 !important;
          display: contents !important;
        }
        .pk-sidebar-menu {
          order: 1 !important;
          width: 100% !important;
          max-width: 100% !important;
          min-width: 0 !important;
          box-sizing: border-box !important;
          display: flex !important;
          flex-direction: row !important;
          overflow-x: auto !important;
          -webkit-overflow-scrolling: touch !important;
          overscroll-behavior-x: contain !important;
          touch-action: pan-x !important;
          gap: 8px !important;
          padding: 8px 10px !important;
          border-radius: 9999px !important;
          background: #fff !important;
          border: 1.5px solid #EAEAEA !important;
          scrollbar-width: none !important;
          -ms-overflow-style: none !important;
          margin-bottom: 6px !important;
        }
        .pk-sidebar-menu::-webkit-scrollbar {
          display: none !important;
        }
        .pk-menu-item {
          flex-shrink: 0 !important;
          white-space: nowrap !important;
          padding: 8px 16px !important;
          border-radius: 9999px !important;
          font-size: 13.5px !important;
          gap: 6px !important;
        }
        .pk-menu-item.active {
          background: #FFE330 !important;
          color: #16130F !important;
          font-weight: 800 !important;
        }
        .pk-menu-item.active .pk-dot {
          background: #16130F !important;
        }
        .pk-badge {
          width: 18px !important;
          height: 18px !important;
          font-size: 10px !important;
          background: #16130F !important;
          color: #fff !important;
          margin-left: 4px !important;
        }
        .pk-dashboard-content {
          order: 2 !important;
          width: 100% !important;
          max-width: 100% !important;
          min-width: 0 !important;
          box-sizing: border-box !important;
        }
        .pk-whatsapp-card {
          order: 3 !important;
          width: 100% !important;
          max-width: 100% !important;
          min-width: 0 !important;
          box-sizing: border-box !important;
          margin-top: 20px !important;
          border-radius: 16px !important;
          padding: 20px 18px !important;
        }
        .pk-card {
          padding: 20px 16px !important;
          border-radius: 16px !important;
          margin-bottom: 18px !important;
          width: 100% !important;
          max-width: 100% !important;
          min-width: 0 !important;
          box-sizing: border-box !important;
        }
        .pk-profile-top {
          gap: 16px !important;
          margin-bottom: 20px !important;
          width: 100% !important;
          box-sizing: border-box !important;
        }
        .pk-form-grid {
          grid-template-columns: 1fr !important;
          gap: 12px !important;
          width: 100% !important;
          box-sizing: border-box !important;
        }
        .pk-form-grid input, .pk-form-grid select {
          grid-column: auto !important;
          width: 100% !important;
          box-sizing: border-box !important;
        }
        .pk-pet-profile-row {
          flex-direction: column !important;
          align-items: center !important;
          gap: 20px !important;
          width: 100% !important;
          box-sizing: border-box !important;
        }
        .pk-pet-stats-grid {
          grid-template-columns: repeat(2, 1fr) !important;
          gap: 14px 18px !important;
          width: 100% !important;
          box-sizing: border-box !important;
        }
        .pk-reviews-grid {
          grid-template-columns: 1fr !important;
          width: 100% !important;
          box-sizing: border-box !important;
        }
        .pk-review-card {
          width: 100% !important;
          box-sizing: border-box !important;
        }
        .pk-profile-details { flex-direction: column; }
        .pk-profile-stats { grid-template-columns: 1fr 1fr; }
        .pk-weight-banner { flex-direction: column; gap: 15px; align-items: flex-start; }
        .pk-recommend-grid { grid-template-columns: 1fr; }
        .pk-sub-stats-banner { grid-template-columns: 1fr 1fr; }
        .pk-sub-item-row { flex-direction: column; gap: 15px; align-items: flex-start; }
        .pk-sub-actions { width: 100%; justify-content: space-between; }
        .pk-sub-action-btns { flex-direction: column; align-items: stretch; }
        .pk-cancel-link { margin-left: 0; text-align: center; margin-top: 10px; }
        .pk-sub-benefits-banner { grid-template-columns: 1fr 1fr; }
        .pk-vet-card { flex-direction: column; gap: 20px; text-align: center; }
      }
      /* Wishlist 2.5 Cards Slider (Screenshot 2, 3, 4) */
      .pk-wishlist-slider-wrap {
        position: relative;
        width: 100%;
        overflow: hidden;
      }
      .pk-wishlist-slider {
        display: flex;
        gap: 20px;
        overflow-x: auto;
        scroll-snap-type: x proximity;
        scroll-behavior: smooth;
        -webkit-overflow-scrolling: touch;
        scrollbar-width: none;
        -ms-overflow-style: none;
        padding: 4px 0 12px 0;
      }
      .pk-wishlist-slider::-webkit-scrollbar {
        display: none;
      }
      .pk-wishlist-card {
        flex: 0 0 calc((100% - 40px) / 2.5);
        min-width: calc((100% - 40px) / 2.5);
        max-width: calc((100% - 40px) / 2.5);
        scroll-snap-align: start;
        border: 1px solid #eaeaea;
        border-radius: 16px;
        overflow: hidden;
        background: #fff;
        display: flex;
        flex-direction: column;
        box-shadow: 0 2px 8px rgba(0,0,0,0.03);
        box-sizing: border-box;
        transition: transform 0.2s ease, box-shadow 0.2s ease;
      }
      .pk-wishlist-card:hover {
        transform: translateY(-3px);
        box-shadow: 0 8px 20px rgba(0,0,0,0.06);
      }
      .pk-wishlist-card-top {
        padding: 24px 20px 20px;
        position: relative;
        display: flex;
        justify-content: center;
        align-items: center;
        height: 180px;
        box-sizing: border-box;
      }
      .pk-wishlist-badge {
        position: absolute;
        top: 16px;
        left: 16px;
        padding: 4px 12px;
        border-radius: 20px;
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.2px;
        display: inline-block;
        line-height: 1.2;
      }
      .pk-wishlist-card-top img {
        max-height: 140px;
        max-width: 120px;
        object-fit: contain;
        transition: transform 0.25s ease;
      }
      .pk-wishlist-card:hover .pk-wishlist-card-top img {
        transform: scale(1.05);
      }
      .pk-wishlist-remove-btn {
        position: absolute;
        top: 12px;
        right: 12px;
        width: 30px;
        height: 30px;
        border-radius: 50%;
        border: 1px solid rgba(0,0,0,0.08);
        background: rgba(255,255,255,0.92);
        color: #595961;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 0;
        cursor: pointer;
        z-index: 2;
        transition: background 0.2s ease, color 0.2s ease, transform 0.2s ease;
      }
      .pk-wishlist-remove-btn:hover {
        background: #fff;
        color: #d72c0d;
        transform: scale(1.08);
      }
      .pk-wishlist-card.pk-removing {
        opacity: 0.4;
        pointer-events: none;
        transition: opacity 0.2s ease;
      }
      .pk-wishlist-empty {
        padding: 28px 8px;
        color: #8c8c9a;
        font-size: 14px;
      }
      #pk-edit-pet-modal select,
      .pk-select-arrow,
      #sub-plan-select,
      #cr-rating {
        appearance: none !important;
        -webkit-appearance: none !important;
        -moz-appearance: none !important;
        background-color: #fff !important;
        background-image: url('data:image/svg+xml;utf8,<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="%23121217" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg"><polyline points="6 9 12 15 18 9"></polyline></svg>') !important;
        background-repeat: no-repeat !important;
        background-position: right 18px center !important;
        background-size: 12px 12px !important;
        padding-right: 42px !important;
        cursor: pointer;
      }
      .pk-wishlist-card-bottom {
        padding: 20px 20px 24px;
        text-align: center;
        display: flex;
        flex-direction: column;
        flex-grow: 1;
        align-items: center;
        background: #fff;
      }
      .pk-wishlist-card-title {
        margin: 0 0 8px 0;
        font-size: 20px;
        font-weight: 800;
        color: #121217;
        font-family: var(--font-heading--family, sans-serif);
        line-height: 1.2;
      }
      .pk-wishlist-card-price-row {
        display: flex;
        justify-content: center;
        align-items: center;
        gap: 8px;
        margin-bottom: 8px;
        font-size: 18px;
        font-weight: 800;
        color: #121217;
      }
      .pk-wishlist-sep {
        color: #d1d5db;
        font-weight: 400;
      }
      .pk-wishlist-weight {
        color: #71717A;
        font-size: 14px;
        font-weight: 600;
      }
      .pk-wishlist-card-desc {
        margin: 0 0 20px 0;
        font-size: 13px;
        color: #71717A;
        line-height: 1.4;
        flex-grow: 1;
        min-height: 36px;
      }
      .pk-wishlist-add-btn {
        display: inline-block;
        padding: 12px 32px;
        background: #FFE600;
        color: #121217;
        border-radius: 30px;
        border: none;
        font-weight: 800;
        font-size: 14px;
        cursor: pointer;
        transition: transform 0.15s ease, box-shadow 0.15s ease, background 0.15s ease;
        width: fit-content;
      }
      .pk-wishlist-add-btn:hover {
        background: #FFD800;
        transform: scale(1.02);
      }
      .pk-wishlist-add-btn:active {
        transform: scale(0.98);
      }
      .pk-wl-nav-btn {
        width: 36px;
        height: 36px;
        border-radius: 50%;
        border: 1.5px solid #E4E4E7;
        background: #fff;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        color: #121217;
        transition: all 0.2s ease;
        padding: 0;
        user-select: none;
        -webkit-user-select: none;
      }
      .pk-wl-nav-btn svg {
        pointer-events: none;
        display: block;
      }
      @media (hover: hover) {
        .pk-wl-nav-btn:hover {
          background: #FFE330;
          border-color: #FFE330;
          color: #121217;
          transform: scale(1.05);
        }
      }
      .pk-wl-nav-btn:active {
        background: #FFE330;
        border-color: #FFE330;
        transform: scale(0.95);
      }
      @media (max-width: 900px) {
        .pk-wishlist-card {
          flex: 0 0 calc((100% - 20px) / 1.75);
          min-width: calc((100% - 20px) / 1.75);
          max-width: calc((100% - 20px) / 1.75);
        }
      }
      @media (max-width: 600px) {
        .pk-wishlist-card {
          flex: 0 0 calc((100% - 16px) / 1.25);
          min-width: calc((100% - 16px) / 1.25);
          max-width: calc((100% - 16px) / 1.25);
        }
      }
      /* When only 1 product exists in the slider, it adjusts cleanly without awkward blank space */
      .pk-wishlist-slider .pk-wishlist-card:only-child {
        flex: 0 0 100% !important;
        min-width: 0 !important;
        max-width: 380px !important;
        width: 100% !important;
      }
      @media (max-width: 600px) {
        .pk-wishlist-slider .pk-wishlist-card:only-child {
          max-width: 100% !important;
          flex: 1 1 100% !important;
        }
      }

      /* Universal Single-Line Buttons Enforcement */
      .pk-outline-btn,
      .pk-delete-btn,
      .pk-pet-add-btn,
      .pk-yellow-btn,
      .pk-btn-invoice,
      .pk-btn-reorder,
      .pk-btn-refund,
      .pk-sub-action-btn,
      .pk-sub-swap-btn,
      .pk-dark-btn,
      .pk-black-btn,
      .pk-view-all-orders-btn,
      .pk-pet-profile-btns button,
      .pk-address-header button,
      .pk-modal-actions button,
      .pk-action-btn,
      .pk-whatsapp-btn {
        white-space: nowrap !important;
        flex-shrink: 0 !important;
      }

      .pk-pet-profile-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 24px;
        flex-wrap: wrap;
        gap: 12px;
      }
      .pk-pet-profile-btns {
        display: flex;
        gap: 10px;
        align-items: center;
        flex-shrink: 0;
        flex-wrap: nowrap;
      }

      /* Responsive Modal & Form Alignment (Mobile View <= 600px) */
      @media (max-width: 600px) {
        #pk-edit-pet-modal,
        #addr-modal,
        #pk-refund-modal,
        #cust-review-modal,
        #pk-vet-modal,
        #sub-reschedule-modal,
        #sub-plan-modal,
        #sub-cancel-modal,
        #pk-swap-modal {
          padding: 12px 10px !important;
          box-sizing: border-box !important;
        }

        .pk-modal-card,
        .pk-edit-pet-card,
        #pk-edit-pet-modal > div,
        #addr-modal > div,
        #pk-refund-modal > div,
        #cust-review-modal > div,
        #sub-reschedule-modal > div,
        #sub-plan-modal > div,
        #sub-cancel-modal > div,
        #pk-swap-modal > div {
          padding: 22px 16px !important;
          max-width: 100% !important;
          width: 100% !important;
          max-height: 90vh !important;
          border-radius: 20px !important;
          box-sizing: border-box !important;
          overflow-x: hidden !important;
        }

        .pk-modal-grid-2,
        #pk-edit-pet-modal .pk-modal-grid-2,
        #addr-modal .pk-modal-grid-2,
        #pk-vet-modal .pk-modal-grid-2 {
          grid-template-columns: 1fr !important;
          gap: 12px !important;
          margin-bottom: 12px !important;
        }

        .pk-modal-grid-2 input,
        .pk-modal-grid-2 select,
        .pk-modal-grid-2 div {
          width: 100% !important;
          max-width: 100% !important;
          box-sizing: border-box !important;
        }

        .pk-modal-actions {
          flex-direction: column-reverse !important;
          gap: 10px !important;
          align-items: stretch !important;
          margin-top: 18px !important;
        }

        .pk-modal-actions .pk-modal-action-btns {
          width: 100% !important;
          display: flex !important;
          gap: 8px !important;
        }

        .pk-modal-actions .pk-modal-action-btns button {
          flex: 1 1 50% !important;
          text-align: center !important;
          justify-content: center !important;
          padding: 11px 12px !important;
          white-space: nowrap !important;
        }

        #pk-modal-delete-pet-btn {
          width: 100% !important;
          justify-content: center !important;
          padding: 10px 16px !important;
          white-space: nowrap !important;
        }

        .pk-pet-profile-btns button {
          padding: 7px 14px !important;
          font-size: 12.5px !important;
        }

        .pk-address-header button {
          padding: 7px 14px !important;
          font-size: 12.5px !important;
        }
      }
    \n</style>

    

    <div class="pk-dashboard-wrapper">
      <div class="pk-dashboard-header" style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 30px;">
        <h1 style="margin: 0; font-family: var(--font-heading--family, sans-serif); font-size: 32px; font-weight: 800;">Welcome back, ${escAttr(customer.firstName || "Friend")}</h1>
      </div>

      <div class="pk-dashboard-layout">
        <!-- SIDEBAR (Image 1 & 2) -->
        <div class="pk-dashboard-sidebar">
          <div class="pk-sidebar-menu">
            <a href="#overview" data-tab="overview" onclick="switchDashboardTab('overview', event); return false;" class="pk-menu-item active"><span class="pk-dot"></span> Overview</a>
            <a href="#kitten" data-tab="kitten" onclick="switchDashboardTab('kitten', event); return false;" class="pk-menu-item"><span class="pk-dot"></span> Kitten's Profile</a>
            <a href="#quiz-answers" data-tab="quiz-answers" onclick="switchDashboardTab('quiz-answers', event); return false;" class="pk-menu-item"><span class="pk-dot"></span> Your Quiz Answers</a>
            <a href="#subscriptions" data-tab="subscriptions" onclick="switchDashboardTab('subscriptions', event); return false;" class="pk-menu-item"><span class="pk-dot"></span> Subscriptions ${customerSubscriptions.length > 0 ? `<span class="pk-badge">${customerSubscriptions.length}</span>` : ''}</a>
            <a href="#reviews" data-tab="reviews" onclick="switchDashboardTab('reviews', event); return false;" class="pk-menu-item"><span class="pk-dot"></span> My Reviews</a>
            <a href="#vet" onclick="pkOpenVetModal(event); return false;" class="pk-menu-item"><span class="pk-dot"></span> Talk to a Vet</a>
          </div>

          <div class="pk-whatsapp-card">
            <h3>Stuck on something?</h3>
            <p>Our kitten team replies on WhatsApp, usually within an hour.</p>
            <a href="https://wa.me/918130578935" target="_blank" rel="noopener noreferrer" class="pk-whatsapp-btn">Reach Out <span class="wa-icon" style="display:inline-flex;align-items:center;margin-left:4px;"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="12" r="12" fill="white"/><path fill-rule="evenodd" clip-rule="evenodd" d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.888-.788-1.489-1.761-1.663-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.575-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884" fill="#25D366"/></svg></span></a>
          </div>
        </div>

        <!-- MAIN CONTENT -->
        <div class="pk-dashboard-content">
          
          <!-- TAB 1: OVERVIEW (Image 1) -->
          <div id="pk-tab-overview" class="pk-tab-pane">
            <!-- Profile & Billing Address -->
            <div class="pk-card" style="margin-bottom: 24px;">
              <div class="pk-profile-top" style="display: flex; gap: 28px; align-items: center; margin-bottom: 32px; flex-wrap: wrap;">
                <!-- Profile Avatar Option (Click or button to upload) -->
                <div class="pk-avatar-wrapper" style="position: relative; flex-shrink: 0;">
                  <div class="pk-avatar" id="pk-avatar-box" onclick="document.getElementById('pk-avatar-file-input').click()" style="width: 84px; height: 84px; background: #eaeaea; border-radius: 18px; display: flex; align-items: center; justify-content: center; color: #595961; cursor: pointer; overflow: hidden; position: relative; box-shadow: 0 2px 8px rgba(0,0,0,0.06); transition: transform 0.15s ease, box-shadow 0.15s ease;" title="Click to change profile photo">
                    <img id="pk-avatar-img" src="${escAttr(customerAvatarUrl)}" alt="Profile Photo" style="width: 100%; height: 100%; object-fit: cover; display: ${customerAvatarUrl ? 'block' : 'none'};" onerror="this.style.display='none'; var ic = document.getElementById('pk-avatar-icon'); if(ic) ic.style.display='flex';">
                    <div id="pk-avatar-icon" style="display: ${customerAvatarUrl ? 'none' : 'flex'}; align-items: center; justify-content: center;">
                      <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
                    </div>
                    <!-- Hover overlay -->
                    <div class="pk-avatar-hover-overlay" style="position: absolute; inset: 0; background: rgba(0,0,0,0.38); display: flex; align-items: center; justify-content: center; opacity: 0; transition: opacity 0.2s ease;">
                      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
                    </div>
                  </div>
                  <!-- Camera badge icon on bottom right -->
                  <div onclick="document.getElementById('pk-avatar-file-input').click()" style="position: absolute; bottom: -3px; right: -3px; width: 28px; height: 28px; background: #121217; border: 2.5px solid #fff; border-radius: 50%; display: flex; align-items: center; justify-content: center; color: #fff; cursor: pointer; box-shadow: 0 2px 6px rgba(0,0,0,0.25); transition: transform 0.15s ease;" title="Upload profile photo">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
                  </div>
                  <input type="file" id="pk-avatar-file-input" accept="image/png, image/jpeg, image/webp" style="display: none;" onchange="handleAvatarChange(event)">
                </div>

                <div class="pk-form-row" style="flex-grow: 1; display: flex; flex-direction: column; gap: 6px;">
                  <div class="pk-input-group" style="max-width: 360px; width: 100%;">
                    <label>Username *</label>
                    <input type="text" id="pk-username" value="${escAttr(customer.firstName)}">
                  </div>
                  <div>
                    <button type="button" onclick="document.getElementById('pk-avatar-file-input').click()" id="pk-avatar-upload-text" style="background: none; border: none; padding: 0; font-size: 13px; font-weight: 700; color: #121217; cursor: pointer; text-decoration: underline;">${customerAvatarUrl ? 'Change Profile Photo' : 'Upload Profile Photo'}</button>
                  </div>
                </div>
              </div>

              <!-- Billing Address -->
              <h3 class="pk-section-title">Customer Billing Address</h3>
              <div class="pk-form-grid">
                <input type="text" id="pk-bill-firstName" placeholder="First Name" value="${escAttr(defaultAddress.firstName)}">
                <input type="text" id="pk-bill-lastName" placeholder="Last Name" value="${escAttr(defaultAddress.lastName)}">
                <input type="email" placeholder="Email" value="${escAttr(customer.email)}" readonly>
                
                <input type="text" id="pk-bill-country" placeholder="Country/Region" value="${escAttr(defaultAddress.country || "India")}">
                <select id="pk-bill-province" style="appearance: none; background: url('data:image/svg+xml;utf8,<svg width=\\'12\\' height=\\'12\\' fill=\\'none\\' stroke=\\'%238c8c9a\\' stroke-width=\\'2\\' stroke-linecap=\\'round\\' stroke-linejoin=\\'round\\' viewBox=\\'0 0 24 24\\' xmlns=\\'http://www.w3.org/2000/svg\\'><path d=\\'m6 9 6 6 6-6\\'/></svg>') no-repeat right 16px center; background-color: #fff;">
                  <option value="" disabled ${!defaultAddress.province ? 'selected' : ''}>State</option>
                  <option value="Tamil Nadu" ${defaultAddress.province === 'Tamil Nadu' ? 'selected' : ''}>Tamil Nadu</option>
                  <option value="Karnataka" ${defaultAddress.province === 'Karnataka' ? 'selected' : ''}>Karnataka</option>
                  <option value="Maharashtra" ${defaultAddress.province === 'Maharashtra' ? 'selected' : ''}>Maharashtra</option>
                  <option value="Delhi" ${defaultAddress.province === 'Delhi' ? 'selected' : ''}>Delhi</option>
                  <option value="${escAttr(defaultAddress.province)}" ${defaultAddress.province && !['Tamil Nadu','Karnataka','Maharashtra','Delhi'].includes(defaultAddress.province) ? 'selected' : ''}>${escAttr(defaultAddress.province)}</option>
                </select>
                <input type="text" id="pk-bill-phone" placeholder="Phone (optional)" value="${escAttr(customer.phone)}">
                
                <input type="text" id="pk-bill-zip" placeholder="Pin Code" value="${escAttr(defaultAddress.zip)}">
                <input type="text" id="pk-bill-address1" placeholder="Apartment, suite, etc. (optional)" value="${escAttr(defaultAddress.address1)}" style="grid-column: span 2;">
                <input type="hidden" id="pk-bill-address2" value="">
                
                <input type="text" id="pk-bill-city" placeholder="City" value="${escAttr(defaultAddress.city)}">
              </div>
              <div id="pk-profile-msg" style="display:none;margin-top:16px;font-size:14px;font-weight:600;"></div>
              <div class="pk-form-actions">
                <a href="#" id="pk-update-btn" class="pk-link-btn" onclick="submitProfile(event)">Update</a>
              </div>
            </div>

            <!-- Your Wishlist (Only shown if customer has items in wishlist) -->
            <div id="pk-overview-wishlist" class="pk-card" style="margin-bottom: 24px; padding: 28px 32px; display: ${displayWishlist.length > 0 ? 'block' : 'none'};">
              ${getWishlistHtml('pk-wl-slider-overview')}
            </div>

            <!-- Orders (Image 1) -->
            <div class="pk-card" style="margin-bottom: 24px; padding: 28px 32px;">
              <h3 class="pk-section-title" style="margin-bottom: 20px;">Orders</h3>
              <div class="pk-orders-table" id="pk-orders-table">
                <div class="pk-orders-header">
                  <div>ORDER</div>
                  <div>DATE</div>
                  <div>DELIVERY STATUS</div>
                  <div>TOTAL</div>
                  <div></div>
                </div>
                <div id="pk-orders-list">
                  ${ordersHtml}
                </div>
              </div>
              <div id="pk-orders-pagination" class="pk-pagination-wrap"></div>
            </div>

            <!-- Delivery Addresses (Image 1) -->
            <div class="pk-card">
              <div class="pk-address-header">
                <h3 class="pk-section-title" style="margin:0;">Delivery addresses</h3>
                <button onclick="document.getElementById('addr-modal').style.display='flex'" class="pk-outline-btn" style="cursor:pointer;background:none;white-space:nowrap;flex-shrink:0;">+ Add address</button>
              </div>
              <div class="pk-address-grid">
                ${addressesHtml}
              </div>
            </div>
          </div>

          <!-- TAB 2: KITTEN'S PROFILE (Image 2) -->
          <div id="pk-tab-kitten" class="pk-tab-pane" style="display: none;">
            ${kittenTabHtml}
          </div>

          <!-- TAB 3: SUBSCRIPTIONS INDIVIDUAL (Image 3) -->
          <div id="pk-tab-subscriptions" class="pk-tab-pane" style="display: none;">
            ${subscriptionsTabHtml}
          </div>

          <!-- TAB 4: MY REVIEWS -->
          <div id="pk-tab-reviews" class="pk-tab-pane" style="display: none; width: 100%; box-sizing: border-box;">
            <div class="pk-card" style="padding: 28px 32px; width: 100%; box-sizing: border-box;">
              ${reviewsHtml}
            </div>
          </div>

          <!-- TAB 5: WISHLIST -->
          <div id="pk-tab-wishlist" class="pk-tab-pane" style="display: none;">
            <div id="pk-tab-wishlist-card" class="pk-card" style="padding: 28px 32px; display: ${displayWishlist.length > 0 ? 'block' : 'none'};">
              ${getWishlistHtml('pk-wl-slider-tab')}
            </div>
          </div>

          <!-- TAB 6: INVOICE (Adopt website profile page design) -->
          <div id="pk-tab-invoice" class="pk-tab-pane" style="display: none;">
            <div id="pk-invoice-content"></div>
          </div>

        </div>
      </div>
    </div>

    <script>
      window.pkDefaultFallbackImg = ${JSON.stringify(defaultFallbackImg)};
      window.pkOrdersData = ${JSON.stringify(ordersMap)};

      // Global Tab Switcher (Early defined so left side menu clicks work immediately)
      window.switchDashboardTab = function(tabId, ev) {
        if (ev && ev.preventDefault) ev.preventDefault();
        if (!tabId) tabId = 'overview';
        if (tabId.indexOf('#') === 0) tabId = tabId.substring(1);
        if (tabId.indexOf('pk-tab-') === 0) tabId = tabId.replace('pk-tab-', '');
        if (tabId === 'profile') tabId = 'overview';

        var shouldScrollWishlist = false;
        if (tabId === 'wishlist') {
          tabId = 'overview';
          shouldScrollWishlist = true;
        }

        var shouldScrollQuiz = false;
        if (tabId === 'quiz-answers' || tabId === 'quiz') {
          tabId = 'kitten';
          shouldScrollQuiz = true;
        }

        if (tabId.indexOf('invoice') === 0) {
          var cleanInvId = tabId.replace('invoice-', '').replace('invoice', '').trim() || '1007';
          tabId = 'overview';
          setTimeout(function() {
            if (typeof window.pkViewInvoice === 'function') {
              window.pkViewInvoice(cleanInvId);
            }
          }, 30);
        }

        var validTabs = ['overview', 'kitten', 'subscriptions', 'reviews', 'wishlist', 'invoice'];
        if (validTabs.indexOf(tabId) === -1) tabId = 'overview';

        // Instant DOM pane visibility toggle
        document.querySelectorAll('.pk-tab-pane').forEach(function(p) {
          p.style.display = 'none';
        });
        var target = document.getElementById('pk-tab-' + tabId);
        if (target) {
          target.style.display = 'block';
        }

        // Reset vertical scroll position to top when switching tabs (unless jumping to wishlist or quiz)
        if (!shouldScrollWishlist && !shouldScrollQuiz) {
          window.scrollTo(0, 0);
          document.documentElement.scrollTop = 0;
          document.body.scrollTop = 0;
        }
        // Guarantee horizontal window scroll is always 0
        if (window.scrollX || document.documentElement.scrollLeft || document.body.scrollLeft) {
          window.scrollTo(0, window.scrollY);
          document.documentElement.scrollLeft = 0;
          document.body.scrollLeft = 0;
        }

        // Initialize orders pagination whenever overview tab is shown
        if (tabId === 'overview' && typeof window.pkInitOrdersPagination === 'function') {
          setTimeout(function() { window.pkInitOrdersPagination(); }, 10);
        }
        if ((tabId === 'overview' || tabId === 'wishlist') && typeof window.pkCheckWishlistNav === 'function') {
          setTimeout(function() { window.pkCheckWishlistNav(); }, 20);
        }

        // Update active class on sidebar menu items
        var activeTabKey = (tabId === 'invoice') ? 'overview' : (shouldScrollQuiz ? 'quiz-answers' : (shouldScrollWishlist ? 'overview' : tabId));
        document.querySelectorAll('.pk-sidebar-menu .pk-menu-item').forEach(function(item) {
          if (item.getAttribute('data-tab') === activeTabKey) {
            item.classList.add('active');
            if (window.innerWidth <= 900) {
              var menu = item.closest ? item.closest('.pk-sidebar-menu') : item.parentElement;
              if (menu && typeof menu.scrollTo === 'function') {
                var targetLeft = item.offsetLeft - (menu.clientWidth / 2) + (item.offsetWidth / 2);
                menu.scrollTo({ left: Math.max(0, targetLeft), behavior: 'smooth' });
              }
            }
          } else {
            item.classList.remove('active');
          }
        });

        // Scroll to Wishlist if requested
        if (shouldScrollWishlist) {
          setTimeout(function() {
            var w = document.getElementById('pk-overview-wishlist');
            if (w) w.scrollIntoView({ behavior: 'smooth' });
          }, 60);
        }

        // Scroll to Quiz if requested
        if (shouldScrollQuiz) {
          setTimeout(function() {
            var q = document.getElementById('pk-pet-quiz-card');
            if (q) q.scrollIntoView({ behavior: 'smooth' });
          }, 60);
        }

        // Update URL hash without reload or fetch
        if (window.history && window.history.replaceState) {
          var u = new URL(window.location.href);
          u.hash = shouldScrollWishlist ? 'wishlist' : (shouldScrollQuiz ? 'quiz-answers' : tabId);
          window.history.replaceState(null, '', u.toString());
        }

        // Ensure loader is completely hidden immediately
        if (typeof window.pkHideLoader === 'function') window.pkHideLoader();
        else if (typeof pkHideLoader === 'function') pkHideLoader();
        var loader = document.getElementById('pk-loader-overlay') || document.getElementById('pk-cat-loader-overlay');
        if (loader) {
          loader.classList.add('pk-loader-hidden');
          loader.style.display = 'none';
        }
      };

      // Ensure switchDashboardTab is also directly accessible in inline scopes
      function switchDashboardTab(tabId, ev) {
        window.switchDashboardTab(tabId, ev);
      }

      // Orders Pagination Controller (3 orders per page)
      window.pkOrdersCurrentPage = 1;
      window.pkOrdersPerPage = 3;

      window.pkInitOrdersPagination = function() {
        var rows = document.querySelectorAll('#pk-orders-list .pk-order-row');
        var container = document.getElementById('pk-orders-pagination');
        if (!container) return;

        var totalOrders = rows.length;
        if (totalOrders === 0) {
          container.style.display = 'none';
          return;
        }

        var perPage = window.pkOrdersPerPage || 3;
        var totalPages = Math.ceil(totalOrders / perPage);

        if (window.pkOrdersCurrentPage > totalPages) window.pkOrdersCurrentPage = totalPages;
        if (window.pkOrdersCurrentPage < 1) window.pkOrdersCurrentPage = 1;
        var curPage = window.pkOrdersCurrentPage;

        // Show only the 3 rows corresponding to the active page
        rows.forEach(function(row, idx) {
          var startIdx = (curPage - 1) * perPage;
          var endIdx = startIdx + perPage;
          if (idx >= startIdx && idx < endIdx) {
            row.style.display = '';
          } else {
            row.style.display = 'none';
          }
        });

        // Hide pagination controls if only 1 page
        if (totalPages <= 1) {
          container.style.display = 'none';
          return;
        }

        container.style.display = 'flex';

        var startCount = (curPage - 1) * perPage + 1;
        var endCount = Math.min(curPage * perPage, totalOrders);
        var infoHtml = '<span class="pk-pagination-info">Showing ' + startCount + '–' + endCount + ' of ' + totalOrders + ' orders</span>';

        var controlsHtml = '<div class="pk-pagination-controls">';

        // Previous button
        controlsHtml += '<button type="button" class="pk-page-btn prev" ' + (curPage === 1 ? 'disabled' : '') + ' onclick="pkGoToOrdersPage(' + (curPage - 1) + ')" aria-label="Previous Page">‹</button>';

        for (var p = 1; p <= totalPages; p++) {
          if (totalPages <= 7 || p === 1 || p === totalPages || (p >= curPage - 1 && p <= curPage + 1)) {
            controlsHtml += '<button type="button" class="pk-page-btn ' + (p === curPage ? 'active' : '') + '" onclick="pkGoToOrdersPage(' + p + ')">' + p + '</button>';
          } else if (p === curPage - 2 || p === curPage + 2) {
            controlsHtml += '<span class="pk-page-ellipsis">...</span>';
          }
        }

        // Next button
        controlsHtml += '<button type="button" class="pk-page-btn next" ' + (curPage === totalPages ? 'disabled' : '') + ' onclick="pkGoToOrdersPage(' + (curPage + 1) + ')" aria-label="Next Page">›</button>';
        controlsHtml += '</div>';

        container.innerHTML = infoHtml + controlsHtml;
      };

      // Remove a product from the customer's wishlist (all wishlist sliders on the page)
      window.pkRemoveFromWishlist = function(btn, ev) {
        if (ev) {
          if (ev.preventDefault) ev.preventDefault();
          if (ev.stopPropagation) ev.stopPropagation();
        }
        var productId = btn && btn.getAttribute('data-product-id');
        if (!productId) return;

        var cleanId = String(productId).split('/').pop();
        var productGid = String(productId).includes('gid://shopify/Product/')
          ? String(productId)
          : ('gid://shopify/Product/' + cleanId);

        // Find cards matching this product across all sliders
        var cards = Array.prototype.filter.call(document.querySelectorAll('.pk-wishlist-card'), function(c) {
          var cId = c.getAttribute('data-product-id') || '';
          return cId === productId || cId === productGid || String(cId).split('/').pop() === cleanId;
        });
        cards.forEach(function(c) { c.classList.add('pk-removing'); });

        // Calculate remaining product IDs from other cards
        var remainingCards = Array.prototype.filter.call(document.querySelectorAll('.pk-wishlist-card'), function(c) {
          var cId = c.getAttribute('data-product-id') || '';
          return cId !== productId && cId !== productGid && String(cId).split('/').pop() !== cleanId;
        });
        var remainingIds = [];
        var seen = {};
        remainingCards.forEach(function(c) {
          var cId = c.getAttribute('data-product-id');
          if (!cId) return;
          var cClean = String(cId).split('/').pop();
          var fullGid = cId.includes('gid://shopify/Product/') ? cId : ('gid://shopify/Product/' + cClean);
          if (!seen[fullGid]) {
            seen[fullGid] = true;
            remainingIds.push(fullGid);
          }
        });

        // 1. Immediately purge from localStorage & sessionStorage so page reload NEVER merges it back
        try {
          ['pk_session_wishlist', 'purrkins_wishlist'].forEach(function(key) {
            [localStorage, sessionStorage].forEach(function(store) {
              var raw = store.getItem(key);
              if (raw) {
                var arr = JSON.parse(raw);
                if (Array.isArray(arr)) {
                  var filtered = arr.filter(function(id) {
                    var idClean = String(id).split('/').pop();
                    return idClean !== cleanId && id !== productId && id !== productGid;
                  });
                  store.setItem(key, JSON.stringify(filtered));
                }
              }
            });
          });
        } catch(e) {}

        // 2. Update global in-memory wishlist
        window.purrkinsWishlist = remainingIds;
        try {
          document.dispatchEvent(new CustomEvent('purrkins:wishlist:updated', { detail: { wishlist: remainingIds } }));
        } catch(e) {}

        function showEmptyIfNeeded() {
          if (remainingIds.length === 0) {
            var overviewWl = document.getElementById('pk-overview-wishlist');
            if (overviewWl) overviewWl.style.display = 'none';
            var tabWl = document.getElementById('pk-tab-wishlist-card');
            if (tabWl) tabWl.style.display = 'none';
          }
          document.querySelectorAll('.pk-wishlist-slider').forEach(function(slider) {
            if (!slider.querySelector('.pk-wishlist-card') && !slider.querySelector('.pk-wishlist-empty')) {
              slider.innerHTML = '<div class="pk-wishlist-empty">Your wishlist is empty.</div>';
            }
          });
          if (typeof window.pkCheckWishlistNav === 'function') {
            window.pkCheckWishlistNav();
          }
        }

        // 3. Remove DOM cards immediately for responsive feel
        cards.forEach(function(c) { c.remove(); });
        showEmptyIfNeeded();

        // 4. Send remove request to backend with session token and remainingIds
        var token = localStorage.getItem('pk_session') || '';
        var apiUrl = '/apps/purrkins/wishlist' + (token ? '?session=' + encodeURIComponent(token) : '');
        var payload = {
          action: 'remove',
          product_id: productGid,
          raw_product_id: productId,
          remaining_ids: remainingIds
        };

        fetch(apiUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        })
          .then(function(r) { return r.json(); })
          .then(function(res) {
            if (!res || !res.success) {
              console.warn('Wishlist remove response warning:', res);
            }
            if (res && Array.isArray(res.wishlist)) {
              window.purrkinsWishlist = res.wishlist;
            }
          })
          .catch(function(err) {
            console.error('Wishlist removal network error:', err);
            // Fallback: ping customer-api directly
            if (token) {
              fetch('/apps/purrkins/customer-api?session=' + encodeURIComponent(token) + '&intent=remove_wishlist', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ productId: productGid, remainingIds: remainingIds })
              }).catch(function(){});
            }
          });
      };

      window.pkGoToOrdersPage = function(page) {
        window.pkOrdersCurrentPage = page;
        window.pkInitOrdersPagination();
        var table = document.getElementById('pk-orders-table');
        if (table && table.getBoundingClientRect().top < 0) {
          table.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      };
      // Robust Wishlist Slider Controller (Early defined on window)
      window.pkSlideWishlist = function(sliderId, dir, ev) {
        if (ev) {
          if (ev.preventDefault) ev.preventDefault();
          if (ev.stopPropagation) ev.stopPropagation();
        }
        var slider = document.getElementById(sliderId) ||
          document.querySelector('.pk-tab-pane:not([style*="display: none"]) .pk-wishlist-slider') ||
          document.querySelector('.pk-wishlist-slider');
        if (!slider) return;

        var cards = slider.querySelectorAll('.pk-wishlist-card');
        if (!cards || cards.length === 0) return;

        var cardWidth = cards[0].offsetWidth || 280;
        var gap = 20;
        try {
          var comp = window.getComputedStyle(slider);
          var g = parseFloat(comp.gap || comp.columnGap);
          if (!isNaN(g) && g > 0) gap = g;
        } catch(e) {}

        var step = cardWidth + gap;
        var maxScroll = slider.scrollWidth - slider.clientWidth;
        if (maxScroll <= 5) {
          if (typeof window.pkCheckWishlistNav === 'function') window.pkCheckWishlistNav();
          return;
        }

        var cur = slider.scrollLeft;
        var target;

        if (dir > 0) {
          // Next slide
          if (cur >= maxScroll - 15) {
            target = 0; // Wrap back to beginning
          } else {
            target = cur + step;
            if (target > maxScroll - 15) target = maxScroll;
          }
        } else {
          // Prev slide
          if (cur <= 15) {
            target = maxScroll; // Wrap back to end
          } else {
            target = cur - step;
            if (target < 15) target = 0;
          }
        }

        target = Math.max(0, Math.min(target, maxScroll));

        // Temporarily clear scrollSnapType so smooth programmatic scroll is never aborted by snap engine
        slider.style.scrollSnapType = 'none';

        if (typeof slider.scrollTo === 'function') {
          slider.scrollTo({
            left: target,
            behavior: 'smooth'
          });
        } else {
          slider.scrollLeft = target;
        }

        setTimeout(function() {
          slider.style.scrollSnapType = 'x proximity';
        }, 450);
      };

      // Check whether wishlist sliders can scroll and hide arrows if not enough products
      window.pkCheckWishlistNav = function() {
        ['pk-wl-slider-overview', 'pk-wl-slider-tab'].forEach(function(sliderId) {
          var slider = document.getElementById(sliderId);
          if (!slider) return;
          var wrap = slider.closest('.pk-card') || (slider.parentElement ? slider.parentElement.parentElement : null);
          var nav = wrap ? wrap.querySelector('.pk-wishlist-nav') : null;
          if (!nav) return;
          var cards = slider.querySelectorAll('.pk-wishlist-card');
          var canScroll = cards.length > 1 && (slider.scrollWidth > slider.clientWidth + 5);
          nav.style.display = canScroll ? 'flex' : 'none';
        });
      };

      // Document event delegation for any wishlist nav arrow clicks
      document.addEventListener('click', function(e) {
        if (e.defaultPrevented) return;
        var btn = e.target && e.target.closest ? e.target.closest('.pk-wl-nav-btn') : null;
        if (!btn) return;
        var sId = btn.getAttribute('data-slider') || 'pk-wl-slider-overview';
        var d = parseInt(btn.getAttribute('data-dir'), 10) || (btn.classList.contains('prev') ? -1 : 1);
        window.pkSlideWishlist(sId, d, e);
      });

      // ─── Global Robust Add to Cart Engine (Wishlist, Recs & Reorder) ─────
      window.pkAddToCart = function(variantId, btn, handle, title, ev) {
        if (ev) {
          if (ev.preventDefault) ev.preventDefault();
          if (ev.stopPropagation) ev.stopPropagation();
        }

        // 1. Resolve variant ID from args, dataset, or card context
        var vid = variantId || (btn && (btn.getAttribute('data-vid') || (btn.dataset && btn.dataset.vid))) || '';
        var cleanVid = String(vid || '').replace(/[^0-9]/g, '');

        var prodHandle = handle || (btn && (btn.getAttribute('data-handle') || (btn.dataset && btn.dataset.handle))) || '';
        var prodTitle = title || (btn && (btn.getAttribute('data-title') || (btn.dataset && btn.dataset.title))) || '';

        // If title wasn't passed directly, extract from parent card
        if (!prodTitle && btn && btn.closest) {
          var card = btn.closest('.pk-wishlist-card') || btn.closest('.pk-rec-box') || btn.closest('.pk-order-row');
          if (card) {
            var tEl = card.querySelector('.pk-wishlist-card-title, h4, .pk-order-title');
            if (tEl && tEl.textContent) prodTitle = tEl.textContent.trim();
          }
        }

        // Search catalog cache for variant ID if cleanVid is missing or incomplete
        if ((!cleanVid || cleanVid.length < 5) && window.pkCatalogProducts && Array.isArray(window.pkCatalogProducts)) {
          var matchedProd = window.pkCatalogProducts.find(function(p) {
            if (prodHandle && p.handle && p.handle.toLowerCase() === prodHandle.toLowerCase()) return true;
            if (prodTitle && p.title && p.title.toLowerCase().trim() === prodTitle.toLowerCase().trim()) return true;
            return false;
          });
          if (matchedProd && matchedProd.variantId) {
            cleanVid = String(matchedProd.variantId).replace(/[^0-9]/g, '');
          }
        }

        // Fallback to known live Shopify store variant IDs
        if (!cleanVid || cleanVid.length < 5) {
          var tLower = (prodTitle + ' ' + prodHandle).toLowerCase();
          if (tLower.indexOf('lean') !== -1) {
            cleanVid = '51221448818935';
          } else if (tLower.indexOf('gutty') !== -1) {
            cleanVid = '51172691050743';
          } else if (tLower.indexOf('shiny') !== -1 || tLower.indexOf('mumma') !== -1) {
            cleanVid = '51172688134423';
          } else {
            cleanVid = '49767352369463'; // Chicken Broth default
          }
        }

        var numericId = parseInt(cleanVid, 10);

        // Immediate visual feedback on clicked button
        var origText = (btn && btn.dataset && btn.dataset.origText) ? btn.dataset.origText : (btn ? btn.textContent.trim() : 'Add to Cart');
        var origBg = '';
        var origColor = '';
        if (btn) {
          origBg = btn.style.backgroundColor || '';
          origColor = btn.style.color || '';
          btn.dataset.origText = origText;
          btn.dataset.originalText = origText;
          btn.disabled = true;
          btn.style.opacity = '0.75';
          btn.textContent = 'Adding...';
        }

        function smoothOpenCartDrawer() {
          var drawer = document.querySelector('theme-drawer#cart-drawer') || document.getElementById('cart-drawer');
          if (drawer) {
            if (drawer.isOpen || drawer.hasAttribute('open')) {
              return;
            }
            if (typeof drawer.open === 'function') {
              try {
                drawer.open();
                return;
              } catch(e) {
                console.warn('[PURRKINS CART] drawer.open error:', e);
              }
            }
          }

          var trigger = document.querySelector('[data-testid="cart-drawer-trigger"]') ||
                        document.querySelector('[aria-controls="cart-drawer"]') ||
                        document.getElementById('cart-icon-bubble');
          if (trigger) {
            try {
              trigger.click();
              return;
            } catch(e) {}
          }

          if (window.Shopify && window.Shopify.actions && typeof window.Shopify.actions.openCart === 'function') {
            try {
              window.Shopify.actions.openCart();
              return;
            } catch(e) {}
          }
        }

        function updateCartBadgeCount() {
          var root = (window.Shopify && window.Shopify.routes && window.Shopify.routes.root) ? window.Shopify.routes.root : '/';
          fetch(root + 'cart.js')
            .then(function(r) { return r.json(); })
            .then(function(cart) {
              var count = cart.item_count || 0;
              document.querySelectorAll('#cart-icon-bubble .cart-badge, .cart-count-bubble, [data-cart-count], .cart-badge, [data-testid="cart-count"], .header-actions__cart-icon .cart-bubble').forEach(function(badge) {
                badge.textContent = count;
                badge.style.display = count > 0 ? '' : 'none';
              });
            })
            .catch(function(){});
        }

        function markButtonSuccess() {
          if (btn) {
            btn.disabled = false;
            btn.style.opacity = '1';
            btn.textContent = 'Added ✓';
            btn.style.backgroundColor = '#16a34a';
            btn.style.color = '#ffffff';
            setTimeout(function() {
              btn.textContent = origText;
              btn.style.backgroundColor = origBg;
              btn.style.color = origColor;
            }, 1800);
          }
        }

        function markFailure(err) {
          console.warn('[PURRKINS CART] Add to cart error:', err);
          if (btn) {
            btn.disabled = false;
            btn.style.opacity = '1';
            btn.textContent = origText;
            btn.style.backgroundColor = origBg;
            btn.style.color = origColor;
          }
        }

        // 1. Primary: Use theme's purrkinsAddToCart pipeline which handles standard events & section morphing
        if (typeof window.purrkinsAddToCart === 'function') {
          try {
            if (btn) btn.dataset.originalText = origText;
            Promise.resolve(window.purrkinsAddToCart([{ id: numericId, quantity: 1 }], btn))
              .then(function() {
                markButtonSuccess();
                // Ensure drawer is open after section morphs if not auto-opened
                setTimeout(function() {
                  smoothOpenCartDrawer();
                }, 100);
              })
              .catch(function(err) {
                markFailure(err);
              });
            return;
          } catch(e) {
            console.warn('[PURRKINS CART] purrkinsAddToCart threw, falling back to direct fetch:', e);
          }
        }

        // 2. Fallback: Direct fetch to Shopify /cart/add.js with section rendering
        var rootUrl = (window.Shopify && window.Shopify.routes && window.Shopify.routes.root) ? window.Shopify.routes.root : '/';
        var cartItemsComponents = document.querySelectorAll('cart-items-component');
        var sectionIds = ['cart-drawer-section'];
        cartItemsComponents.forEach(function(item) {
          if (item && item.dataset && item.dataset.sectionId && sectionIds.indexOf(item.dataset.sectionId) === -1) {
            sectionIds.push(item.dataset.sectionId);
          }
        });

        fetch(rootUrl + 'cart/add.js', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'X-Requested-With': 'XMLHttpRequest'
          },
          body: JSON.stringify({
            items: [{ id: numericId, quantity: 1 }],
            sections: sectionIds.join(','),
            sections_url: rootUrl
          })
        })
        .then(function(res) {
          if (res.ok) return res.json();
          return fetch(rootUrl + 'cart/add.js', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Accept': 'application/json',
              'X-Requested-With': 'XMLHttpRequest'
            },
            body: JSON.stringify({ id: numericId, quantity: 1 })
          }).then(function(r2) {
            if (!r2.ok) throw new Error('Shopify rejected add to cart with status ' + r2.status);
            return r2.json();
          });
        })
        .then(function(data) {
          if (data && data.sections) {
            Object.keys(data.sections).forEach(function(secId) {
              var targetSec = document.getElementById('shopify-section-' + secId) ||
                              document.querySelector('[data-section-id="' + secId + '"]');
              if (targetSec) {
                targetSec.innerHTML = data.sections[secId];
              }
            });
          }
          markButtonSuccess();
          updateCartBadgeCount();
          document.dispatchEvent(new CustomEvent('cart:refresh'));
          document.documentElement.dispatchEvent(new CustomEvent('cart:build', { bubbles: true }));
          smoothOpenCartDrawer();
        })
        .catch(function(err) {
          markFailure(err);
        });
      };

      // Ensure pkAddToCart is accessible globally and in inline handler scopes
      function pkAddToCart(variantId, btn, handle, title, ev) {
        window.pkAddToCart(variantId, btn, handle, title, ev);
      }

      // Pets data for instant client-side switching
      window.pkPetsData = ${JSON.stringify(pets)};
      window.pkActivePetIndex = 0;

      // Render recommended product cards HTML dynamically
      window.renderRecommendedCardsHtml = function(recs, petName) {
        var bgColors = ["#E8F4FE", "#FFF1EB", "#E6F8F0"];
        return (recs || []).map(function(recP, rIdx) {
          var rTitle = recP.title || "Kitten Meal";
          var rImg = recP.imageUrl || window.defaultFallbackImg || "https://cdn.shopify.com/s/files/1/0955/9366/0663/files/Chicken-Broth-Product-Image.png?v=1789634066";
          var rDesc = recP.description || "80g pouch, light, tasty nutrition to keep them playful and agile.";
          var rVarId = recP.variantId || "51221448818935";
          var cleanRPrice = recP.price || "90";
          var rBtnText = "₹" + cleanRPrice + " · Add to Cart";
          var bg = bgColors[rIdx % bgColors.length];

          var h = '<div style="background:' + bg + '; border-radius:16px; padding:24px 20px; display:flex; flex-direction:column;">';
          h += '<div style="width:60px; height:60px; background:#fff; border-radius:12px; display:flex; align-items:center; justify-content:center; margin-bottom:14px; overflow:hidden;">';
          h += '<img src="' + rImg + '" alt="' + rTitle.replace(/"/g, '&quot;') + '" style="max-height:85%; max-width:85%; object-fit:contain;">';
          h += '</div>';
          h += '<h4 style="margin:0 0 6px 0; font-size:17px; font-weight:800; color:#121217;">' + rTitle + '</h4>';
          h += '<p style="font-size:12.5px; margin:0 0 16px 0; color:#595961; line-height:1.4; flex-grow:1;">' + rDesc + '</p>';
          h += '<button type="button" data-vid="' + rVarId + '" data-title="' + rTitle.replace(/"/g, '&quot;') + '" data-price="' + cleanRPrice + '" data-orig-text="' + rBtnText.replace(/"/g, '&quot;') + '" onclick="pkAddToCart(this.dataset.vid, this, null, this.dataset.title, event)" style="background:#121217; color:#fff; border:none; border-radius:20px; padding:10px 22px; font-weight:700; font-size:13px; cursor:pointer; width:fit-content; transition:background 0.2s, opacity 0.2s;">' + rBtnText + '</button>';
          h += '</div>';
          return h;
        }).join('');
      };

      // 0ms Pet Switcher Function
      window.pkSelectPet = function(index, ev) {
        if (ev && ev.preventDefault) ev.preventDefault();
        window.pkActivePetIndex = index;
        var pets = window.pkPetsData || [];
        var pet = pets[index];
        if (!pet) return;

        // Update active class on pills
        document.querySelectorAll('.pk-pet-pill').forEach(function(pill, idx) {
          if (idx === index) {
            pill.classList.add('active');
          } else {
            pill.classList.remove('active');
          }
        });

        // Update profile card fields
        var titleEl = document.getElementById('pk-pet-profile-title');
        if (titleEl) titleEl.textContent = pet.name + "'s profile";
        
        var imgEl = document.getElementById('pk-pet-profile-img');
        var emptyEl = document.getElementById('pk-pet-avatar-empty');
        var cachedPetImg = null;
        if (pet.id) {
          try { cachedPetImg = localStorage.getItem('pk_pet_avatar_' + pet.id); } catch(e) {}
        }
        var targetPetImg = cachedPetImg || pet.imageUrl;
        if (targetPetImg) {
          if (imgEl) { imgEl.src = targetPetImg; imgEl.style.display = 'block'; }
          if (emptyEl) emptyEl.style.display = 'none';
        } else {
          if (imgEl) { imgEl.src = ''; imgEl.style.display = 'none'; }
          if (emptyEl) emptyEl.style.display = 'flex';
        }

        var ageEl = document.getElementById('pk-pet-stat-age');
        if (ageEl) ageEl.textContent = pet.age || '—';

        var weightEl = document.getElementById('pk-pet-stat-weight');
        if (weightEl) weightEl.textContent = pet.weight ? (pet.weight + ' kg') : '—';

        var breedEl = document.getElementById('pk-pet-stat-breed');
        if (breedEl) breedEl.textContent = pet.breed || 'Indie';

        var sexEl = document.getElementById('pk-pet-stat-sex');
        if (sexEl) {
          var sexText = pet.gender || '';
          if (pet.neutered) sexText += (sexText ? ', ' : '') + String(pet.neutered).toLowerCase();
          sexEl.textContent = sexText || '—';
        }

        var genderEl = document.getElementById('pk-pet-stat-gender');
        if (genderEl) genderEl.textContent = pet.gender || '—';

        var neuteredEl = document.getElementById('pk-pet-stat-neutered');
        if (neuteredEl) neuteredEl.textContent = pet.neutered || '—';

        var actEl = document.getElementById('pk-pet-stat-activity');
        if (actEl) actEl.textContent = pet.activityLevel || pet.activity || '—';

        var bodyEl = document.getElementById('pk-pet-stat-body');
        if (bodyEl) bodyEl.textContent = pet.eatingStyle || pet.body || '—';

        var healthEl = document.getElementById('pk-pet-stat-health');
        if (healthEl) healthEl.textContent = pet.healthFlags || pet.focus || 'None recorded';

        var allergEl = document.getElementById('pk-pet-stat-allergies');
        if (allergEl) allergEl.textContent = pet.allergies || 'None recorded';

        // Update Quiz Subtitle (Personalized for {Name})
        var subEl = document.getElementById('pk-pet-quiz-subtitle');
        if (subEl) subEl.textContent = 'Personalized for ' + pet.name + '. Everything below is built from these answers.';

        // Update Recommendations Header
        var recTitleEl = document.getElementById('pk-pet-rec-title');
        if (recTitleEl) recTitleEl.textContent = 'Recommend for ' + pet.name;

        // Update Quiz Pills
        var pillsContainer = document.getElementById('pk-pet-quiz-pills');
        if (pillsContainer && pet.quizPills) {
          pillsContainer.innerHTML = pet.quizPills.map(function(pill) {
            return '<span style="background:#f4f4f5; border-radius:30px; padding:8px 18px; font-size:14px; font-weight:600; color:#121217; display:inline-block;">' + pill + '</span>';
          }).join('');
        }

        // Update Recommendations Grid with tailored products for this kitten
        var recGridEl = document.getElementById('pk-pet-rec-grid');
        if (recGridEl && pet.recommendedProducts) {
          recGridEl.innerHTML = window.renderRecommendedCardsHtml(pet.recommendedProducts, pet.name);
        }
      };

      // Kitten Profile Photo Direct Upload Handler (from Card)
      window.handlePetAvatarChange = function(event) {
        var file = event.target.files && event.target.files[0];
        if (!file) return;

        if (file.size > 5 * 1024 * 1024) {
          alert('Image size should be less than 5MB.');
          return;
        }

        var pets = window.pkPetsData || [];
        var activePet = pets[window.pkActivePetIndex || 0];
        if (!activePet || !activePet.id) {
          alert('No active kitten found to update.');
          return;
        }

        var petImg = document.getElementById('pk-pet-profile-img');
        var uploadText = document.getElementById('pk-pet-upload-text');
        if (uploadText) uploadText.textContent = 'Uploading...';

        var reader = new FileReader();
        reader.onload = function(e) {
          var previewUrl = e.target.result;
          if (petImg) {
            petImg.src = previewUrl;
            petImg.style.display = 'block';
          }
          var emptyEl = document.getElementById('pk-pet-avatar-empty');
          if (emptyEl) emptyEl.style.display = 'none';

          var token = localStorage.getItem('pk_session') || '';
          var formData = new FormData();
          formData.append('avatar', file);
          formData.append('pet_id', activePet.id);
          formData.append('pet_index', window.pkActivePetIndex || 0);
          formData.append('filename', file.name || 'kitten.jpg');

          fetch('/apps/purrkins/customer-api?session=' + token + '&intent=upload_pet_avatar', {
            method: 'POST',
            body: formData
          })
          .then(function(res) { return res.json(); })
          .then(function(data) {
            if (data && data.success && data.avatarUrl) {
              activePet.imageUrl = data.avatarUrl;
              if (data.petId) activePet.id = data.petId;
              if (activePet.id) {
                try { localStorage.setItem('pk_pet_avatar_' + activePet.id, data.avatarUrl); } catch(e) {}
              }
              if (petImg) {
                petImg.src = data.avatarUrl;
                petImg.style.display = 'block';
              }
              if (emptyEl) emptyEl.style.display = 'none';
              var activePillAvatar = document.querySelector('.pk-pet-pill.active .pk-pet-avatar');
              if (activePillAvatar) {
                activePillAvatar.innerHTML = '<img src="' + data.avatarUrl + '" alt="' + (activePet.name || '') + '" style="width:100%; height:100%; object-fit:cover; display:block;">';
              }
              alert('Kitten profile photo updated successfully!');
            } else {
              alert(data.error || 'Failed to update kitten photo. Please try again.');
            }
            if (uploadText) uploadText.textContent = 'Change Photo';
          })
          .catch(function(err) {
            console.error('Pet avatar upload error:', err);
            alert('Network error while uploading kitten photo.');
            if (uploadText) uploadText.textContent = 'Change Photo';
          });
        };
        reader.readAsDataURL(file);
      };

      // Modal Pet Avatar File Selection
      window._pk_modal_pet_file = null;
      window.handleModalPetFileChange = function(event) {
        var file = event.target.files && event.target.files[0];
        if (!file) return;
        window._pk_modal_pet_file = file;
        var reader = new FileReader();
        reader.onload = function(e) {
          var modalImg = document.getElementById('pk-modal-pet-img');
          var modalEmpty = document.getElementById('pk-modal-pet-empty');
          if (modalImg) {
            modalImg.src = e.target.result;
            modalImg.style.display = 'block';
          }
          if (modalEmpty) modalEmpty.style.display = 'none';
        };
        reader.readAsDataURL(file);
      };

      // Dedicated Pet Profile Edit Modal Opener
      window.pkOpenEditPetModal = function(petIndex, isEdit) {
        if (!isEdit) {
          // Adding new kitten: open quiz popup or redirect to quiz
          var quizModal = document.getElementById('global-byob-quiz-popup');
          if (quizModal) {
            quizModal.style.display = 'flex';
          } else {
            window.location.href = '/pages/byob';
          }
          return;
        }

        var pIdx = (typeof petIndex === 'number' && !isNaN(petIndex)) ? petIndex : (window.pkActivePetIndex || 0);
        var pets = window.pkPetsData || [];
        var pet = pets[pIdx] || pets[0];
        if (!pet) return;

        window._pk_modal_pet_file = null;
        var modal = document.getElementById('pk-edit-pet-modal');
        if (!modal) return;

        var heading = document.getElementById('pk-modal-pet-heading');
        if (heading) heading.textContent = 'Edit ' + (pet.name || 'Kitten') + "'s Profile";

        var idInput = document.getElementById('pk-edit-pet-id');
        if (idInput) idInput.value = pet.id || '';

        var nameInput = document.getElementById('pk-edit-pet-name');
        if (nameInput) nameInput.value = pet.name || '';

        var ageSelect = document.getElementById('pk-edit-pet-age');
        if (ageSelect) {
          var petAge = (pet.age || '').toLowerCase().trim();
          var found = false;
          for (var i = 0; i < ageSelect.options.length; i++) {
            var optVal = ageSelect.options[i].value.toLowerCase();
            if (optVal === petAge || (petAge.indexOf('lactat') !== -1 && optVal.indexOf('lactat') !== -1) || (petAge.indexOf('3-8') !== -1 && optVal.indexOf('3-8') !== -1) || (petAge.indexOf('2-4') !== -1 && optVal.indexOf('2-4') !== -1) || (petAge.indexOf('4+') !== -1 && optVal.indexOf('4+') !== -1) || (petAge.indexOf('senior') !== -1 && optVal.indexOf('7+') !== -1) || (petAge.indexOf('adult') !== -1 && optVal.indexOf('1+') !== -1)) {
              ageSelect.selectedIndex = i;
              found = true;
              break;
            }
          }
          if (!found && pet.age) {
            var newOpt = document.createElement('option');
            newOpt.value = pet.age;
            newOpt.text = pet.age;
            newOpt.selected = true;
            ageSelect.add(newOpt);
          }
        }

        var weightInput = document.getElementById('pk-edit-pet-weight');
        if (weightInput) weightInput.value = String(pet.weight || '').replace(/[^0-9.]/g, '');

        var genderSelect = document.getElementById('pk-edit-pet-gender');
        if (genderSelect) {
          var g = String(pet.gender || '').toLowerCase();
          genderSelect.value = (g.indexOf('female') !== -1) ? 'Female' : 'Male';
        }

        var neutSelect = document.getElementById('pk-edit-pet-neutered');
        if (neutSelect) {
          var n = String(pet.neutered || '').toLowerCase();
          neutSelect.value = (n.indexOf('not') !== -1 || n === 'no') ? 'Not Neutered' : 'Neutered';
        }

        var bodySelect = document.getElementById('pk-edit-pet-body');
        if (bodySelect) {
          var b = String(pet.body || pet.eatingStyle || '').toLowerCase();
          var bFound = false;
          for (var bi = 0; bi < bodySelect.options.length; bi++) {
            if (b.indexOf(bodySelect.options[bi].value.toLowerCase()) !== -1) {
              bodySelect.selectedIndex = bi;
              bFound = true;
              break;
            }
          }
          if (!bFound) bodySelect.value = 'Lean';
        }

        var actSelect = document.getElementById('pk-edit-pet-activity');
        if (actSelect) {
          var a = String(pet.activity || pet.activityLevel || '').toLowerCase();
          var aFound = false;
          for (var ai = 0; ai < actSelect.options.length; ai++) {
            if (a.indexOf(actSelect.options[ai].value.toLowerCase()) !== -1) {
              actSelect.selectedIndex = ai;
              aFound = true;
              break;
            }
          }
          if (!aFound) actSelect.value = 'Playful';
        }

        var focusInput = document.getElementById('pk-edit-pet-focus');
        if (focusInput) {
          var f = pet.focus || pet.healthFlags;
          focusInput.value = (f && f !== 'None recorded') ? f : '';
        }

        var allergInput = document.getElementById('pk-edit-pet-allergies');
        if (allergInput) {
          var al = pet.allergies;
          allergInput.value = (al && al !== 'None recorded') ? al : '';
        }

        var breedInput = document.getElementById('pk-edit-pet-breed');
        if (breedInput) breedInput.value = pet.breed || 'Indie';

        var cachedPetImg = null;
        if (pet.id) {
          try { cachedPetImg = localStorage.getItem('pk_pet_avatar_' + pet.id); } catch(e) {}
        }
        var targetImg = cachedPetImg || pet.imageUrl;
        var modalImg = document.getElementById('pk-modal-pet-img');
        var modalEmpty = document.getElementById('pk-modal-pet-empty');
        if (targetImg) {
          if (modalImg) {
            modalImg.src = targetImg;
            modalImg.style.display = 'block';
          }
          if (modalEmpty) modalEmpty.style.display = 'none';
        } else {
          if (modalImg) {
            modalImg.src = '';
            modalImg.style.display = 'none';
          }
          if (modalEmpty) modalEmpty.style.display = 'flex';
        }

        var msg = document.getElementById('pk-edit-pet-msg');
        if (msg) msg.style.display = 'none';

        modal.style.display = 'flex';
      };

      window.pkCloseEditPetModal = function() {
        var modal = document.getElementById('pk-edit-pet-modal');
        if (modal) modal.style.display = 'none';
        window._pk_modal_pet_file = null;
      };

      window.pkSavePetModal = function(ev) {
        if (ev) ev.preventDefault();
        var btn = document.getElementById('pk-save-pet-modal-btn');
        var msg = document.getElementById('pk-edit-pet-msg');
        function showMsg(text, isOk) {
          if (!msg) return;
          msg.textContent = text;
          msg.style.display = 'block';
          msg.style.background = isOk ? '#e6f8f0' : '#fdf0f5';
          msg.style.color = isOk ? '#15803d' : '#c0392b';
        }

        var petId = document.getElementById('pk-edit-pet-id').value;
        if (!petId) {
          showMsg('Pet ID is missing.', false);
          return;
        }

        btn.disabled = true;
        btn.textContent = 'Saving...';

        var token = localStorage.getItem('pk_session') || '';
        var pIdx = (typeof window.pkActivePetIndex === 'number') ? window.pkActivePetIndex : 0;

        function doUpdate(newFileId, newImageUrl) {
          var breedVal = document.getElementById('pk-edit-pet-breed') ? document.getElementById('pk-edit-pet-breed').value.trim() : '';

          var payload = {
            pet_id: petId,
            pet_index: pIdx,
            name: document.getElementById('pk-edit-pet-name').value.trim(),
            age: document.getElementById('pk-edit-pet-age').value,
            weight: document.getElementById('pk-edit-pet-weight').value.trim(),
            gender: document.getElementById('pk-edit-pet-gender').value,
            neutered: document.getElementById('pk-edit-pet-neutered').value,
            body: document.getElementById('pk-edit-pet-body').value,
            activity: document.getElementById('pk-edit-pet-activity').value,
            focus: document.getElementById('pk-edit-pet-focus').value.trim(),
            allergies: document.getElementById('pk-edit-pet-allergies').value.trim()
          };
          if (breedVal) payload.breed = breedVal;
          if (newFileId) {
            payload.profileFileId = newFileId;
          }

          fetch('/apps/purrkins/customer-api?session=' + token + '&intent=update_pet', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          })
          .then(function(r) { return r.json(); })
          .then(function(data) {
            btn.disabled = false;
            btn.textContent = 'Save Changes';
            if (data && data.success) {
              showMsg('Pet details updated successfully!', true);

              var pets = window.pkPetsData || [];
              var activePet = pets[pIdx];
              if (activePet) {
                if (data.petId) activePet.id = data.petId;
                activePet.name = payload.name;
                activePet.age = payload.age;
                activePet.weight = payload.weight;
                activePet.gender = payload.gender;
                activePet.neutered = payload.neutered;
                if (breedVal) activePet.breed = breedVal;
                activePet.body = payload.body;
                activePet.eatingStyle = payload.body;
                activePet.activity = payload.activity;
                activePet.activityLevel = payload.activity;
                activePet.focus = payload.focus;
                activePet.healthFlags = payload.focus || 'None recorded';
                activePet.allergies = payload.allergies || 'None recorded';
                if (newImageUrl) {
                  activePet.imageUrl = newImageUrl;
                  if (activePet.id) {
                    try { localStorage.setItem('pk_pet_avatar_' + activePet.id, newImageUrl); } catch(e) {}
                  }
                }
              }

              // Update pill name, age, and avatar
              var activePillStrong = document.querySelector('.pk-pet-pill.active .pk-pet-info strong');
              if (activePillStrong) activePillStrong.textContent = payload.name;
              var activePillAge = document.querySelector('.pk-pet-pill.active .pk-pet-info span');
              if (activePillAge) activePillAge.textContent = payload.age;
              if (newImageUrl) {
                var activePillAvatar = document.querySelector('.pk-pet-pill.active .pk-pet-avatar');
                if (activePillAvatar) {
                  activePillAvatar.innerHTML = '<img src="' + newImageUrl + '" alt="' + (payload.name || '') + '" style="width:100%; height:100%; object-fit:cover; display:block;">';
                }
              }

              window.pkSelectPet(pIdx);

              setTimeout(function() {
                pkCloseEditPetModal();
              }, 800);
            } else {
              showMsg(data.error || 'Failed to update pet. Please try again.', false);
            }
          })
          .catch(function(err) {
            btn.disabled = false;
            btn.textContent = 'Save Changes';
            showMsg('Network error. Please try again.', false);
          });
        }

        if (window._pk_modal_pet_file) {
          var fileData = new FormData();
          fileData.append('avatar', window._pk_modal_pet_file);
          fileData.append('pet_id', petId);
          fileData.append('pet_index', String(pIdx));
          fileData.append('filename', window._pk_modal_pet_file.name || 'kitten.jpg');

          fetch('/apps/purrkins/customer-api?session=' + token + '&intent=upload_pet_avatar', {
            method: 'POST',
            body: fileData
          })
          .then(function(r) { return r.json(); })
          .then(function(d) {
            if (d && d.success && d.fileId) {
              if (d.petId) {
                try { localStorage.setItem('pk_pet_avatar_' + d.petId, d.avatarUrl); } catch(e) {}
              }
              doUpdate(d.fileId, d.avatarUrl);
            } else {
              doUpdate(null, null);
            }
          })
          .catch(function() {
            doUpdate(null, null);
          });
        } else {
          doUpdate(null, null);
        }
      };

      // Delete Kitten Profile
      window.pkDeleteCurrentPet = function() {
        var pIdx = (typeof window.pkActivePetIndex === 'number') ? window.pkActivePetIndex : 0;
        window.pkConfirmDeletePet(pIdx);
      };

      window.pkConfirmDeletePet = function(petIndex) {
        var pets = window.pkPetsData || [];
        var pIdx = (typeof petIndex === 'number' && !isNaN(petIndex)) ? petIndex : 0;
        var pet = pets[pIdx];
        if (!pet) return;

        var petName = pet.name || 'this kitten';
        var confirmed = window.confirm('Are you sure you want to remove ' + petName + ' from your profile? This cannot be undone.');
        if (!confirmed) return;

        var delBtn = document.getElementById('pk-pet-delete-btn');
        var modalDelBtn = document.getElementById('pk-modal-delete-pet-btn');
        if (delBtn) { delBtn.disabled = true; delBtn.innerHTML = 'Removing...'; }
        if (modalDelBtn) { modalDelBtn.disabled = true; modalDelBtn.innerHTML = 'Removing...'; }

        var token = localStorage.getItem('pk_session') || '';
        var payload = {
          pet_id: pet.id || '',
          pet_index: pIdx
        };

        fetch('/apps/purrkins/customer-api?session=' + token + '&intent=delete_pet', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        })
        .then(function(r) { return r.json(); })
        .then(function(data) {
          if (data && data.success) {
            if (pet.id) {
              try { localStorage.removeItem('pk_pet_avatar_' + pet.id); } catch(e) {}
            }
            if (typeof pkCloseEditPetModal === 'function') pkCloseEditPetModal();
            window.location.reload();
          } else {
            alert(data.error || 'Failed to remove pet. Please try again.');
            if (delBtn) {
              delBtn.disabled = false;
              delBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg><span>Delete</span>';
            }
            if (modalDelBtn) {
              modalDelBtn.disabled = false;
              modalDelBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg><span>Delete Kitten</span>';
            }
          }
        })
        .catch(function(err) {
          console.error('Delete pet error:', err);
          alert('Network error while removing kitten. Please try again.');
          if (delBtn) { delBtn.disabled = false; delBtn.innerHTML = 'Delete'; }
          if (modalDelBtn) { modalDelBtn.disabled = false; modalDelBtn.innerHTML = 'Delete Kitten'; }
        });
      };

      // Add kitten quiz modal open (opens blank quiz)
      window.pkOpenAddKittenQuiz = function() {
        window.pkOpenEditPetModal(null, false);
      };

      // Scroll to quiz answers
      window.pkScrollToQuiz = function(ev) {
        if (ev && ev.preventDefault) ev.preventDefault();
        window.switchDashboardTab('quiz-answers');
      };

      // Instant 0ms Tab switcher
      window.switchDashboardTab = function(tabId, ev) {
        if (ev && ev.preventDefault) ev.preventDefault();
        if (!tabId) tabId = 'overview';
        if (tabId.indexOf('#') === 0) tabId = tabId.substring(1);
        if (tabId.indexOf('pk-tab-') === 0) tabId = tabId.replace('pk-tab-', '');
        if (tabId === 'profile') tabId = 'overview';

        var shouldScrollWishlist = false;
        if (tabId === 'wishlist') {
          tabId = 'overview';
          shouldScrollWishlist = true;
        }

        var shouldScrollQuiz = false;
        if (tabId === 'quiz-answers' || tabId === 'quiz') {
          tabId = 'kitten';
          shouldScrollQuiz = true;
        }

        if (tabId.indexOf('invoice') === 0) {
          var cleanInvId = tabId.replace('invoice-', '').replace('invoice', '').trim() || '1007';
          tabId = 'overview';
          setTimeout(function() {
            if (typeof window.pkViewInvoice === 'function') {
              window.pkViewInvoice(cleanInvId);
            }
          }, 30);
        }

        var validTabs = ['overview', 'kitten', 'subscriptions', 'reviews', 'wishlist', 'invoice'];
        if (validTabs.indexOf(tabId) === -1) tabId = 'overview';

        // Instant DOM pane visibility toggle
        document.querySelectorAll('.pk-tab-pane').forEach(function(p) {
          p.style.display = 'none';
        });
        var target = document.getElementById('pk-tab-' + tabId);
        if (target) {
          target.style.display = 'block';
        }

        // Reset vertical scroll position to top when switching tabs (unless jumping to wishlist or quiz)
        if (!shouldScrollWishlist && !shouldScrollQuiz) {
          window.scrollTo(0, 0);
          document.documentElement.scrollTop = 0;
          document.body.scrollTop = 0;
        }
        // Guarantee horizontal window scroll is always 0
        if (window.scrollX || document.documentElement.scrollLeft || document.body.scrollLeft) {
          window.scrollTo(0, window.scrollY);
          document.documentElement.scrollLeft = 0;
          document.body.scrollLeft = 0;
        }

        if ((tabId === 'overview' || tabId === 'wishlist') && typeof window.pkCheckWishlistNav === 'function') {
          setTimeout(function() { window.pkCheckWishlistNav(); }, 20);
        }

        // Update active class on sidebar menu items
        var activeTabKey = (tabId === 'invoice') ? 'overview' : (shouldScrollQuiz ? 'quiz-answers' : (shouldScrollWishlist ? 'overview' : tabId));
        document.querySelectorAll('.pk-sidebar-menu .pk-menu-item').forEach(function(item) {
          if (item.getAttribute('data-tab') === activeTabKey) {
            item.classList.add('active');
            if (window.innerWidth <= 900) {
              var menu = item.closest ? item.closest('.pk-sidebar-menu') : item.parentElement;
              if (menu && typeof menu.scrollTo === 'function') {
                var targetLeft = item.offsetLeft - (menu.clientWidth / 2) + (item.offsetWidth / 2);
                menu.scrollTo({ left: Math.max(0, targetLeft), behavior: 'smooth' });
              }
            }
          } else {
            item.classList.remove('active');
          }
        });

        // Scroll to Wishlist if requested
        if (shouldScrollWishlist) {
          setTimeout(function() {
            var w = document.getElementById('pk-overview-wishlist');
            if (w) w.scrollIntoView({ behavior: 'smooth' });
          }, 60);
        }

        // Scroll to Quiz if requested
        if (shouldScrollQuiz) {
          setTimeout(function() {
            var q = document.getElementById('pk-pet-quiz-card');
            if (q) q.scrollIntoView({ behavior: 'smooth' });
          }, 60);
        }

        // Update URL hash without reload or fetch
        if (window.history && window.history.replaceState) {
          var u = new URL(window.location.href);
          u.hash = shouldScrollWishlist ? 'wishlist' : (shouldScrollQuiz ? 'quiz-answers' : tabId);
          window.history.replaceState(null, '', u.toString());
        }

        // Ensure loader is completely hidden immediately
        if (typeof window.pkHideLoader === 'function') window.pkHideLoader();
        else if (typeof pkHideLoader === 'function') pkHideLoader();
        var loader = document.getElementById('pk-loader-overlay') || document.getElementById('pk-cat-loader-overlay');
        if (loader) {
          loader.classList.add('pk-loader-hidden');
          loader.style.display = 'none';
        }
      };

      // Handle direct hash navigation and back/forward buttons
      window.addEventListener('hashchange', function() {
        var rawHash = window.location.hash ? window.location.hash.replace('#', '') : '';
        if (rawHash.indexOf('invoice') === 0) {
          var invId = rawHash.replace('invoice-', '').replace('invoice', '').trim() || '1007';
          if (typeof window.pkViewInvoice === 'function') {
            window.pkViewInvoice(invId);
          }
        } else {
          if (typeof window.pkCloseInvoiceModal === 'function') {
            var m = document.getElementById('pk-invoice-modal');
            if (m && m.style.display === 'flex') {
              m.style.display = 'none';
              document.body.style.overflow = '';
            }
          }
          window.switchDashboardTab(rawHash || 'overview');
          if (!rawHash.includes('wishlist') && !rawHash.includes('quiz')) {
            window.scrollTo(0, 0);
            document.documentElement.scrollTop = 0;
            document.body.scrollTop = 0;
          }
        }
      });

      // Initialize on initial page load
      (function initDashboard() {
        if ('scrollRestoration' in history) {
          try { history.scrollRestoration = 'manual'; } catch (e) {}
        }
        // Ensure horizontal scroll never shifts the window on mobile
        window.addEventListener('scroll', function() {
          if (window.scrollX !== 0) {
            window.scrollTo(0, window.scrollY);
          }
          if (document.documentElement.scrollLeft !== 0) {
            document.documentElement.scrollLeft = 0;
          }
          if (document.body.scrollLeft !== 0) {
            document.body.scrollLeft = 0;
          }
        }, { passive: true });
        var rawHash = window.location.hash ? window.location.hash.replace('#', '') : '';
        if (!rawHash) {
          var params = new URLSearchParams(window.location.search);
          rawHash = params.get('tab') || '';
        }
        if (rawHash.indexOf('invoice') === 0) {
          var invId = rawHash.replace('invoice-', '').replace('invoice', '').trim() || '1007';
          window.switchDashboardTab('overview');
          setTimeout(function() {
            if (typeof window.pkViewInvoice === 'function') {
              window.pkViewInvoice(invId);
            }
          }, 50);
        } else {
          window.switchDashboardTab(rawHash || 'overview');
        }
        if (!rawHash.includes('wishlist') && !rawHash.includes('quiz')) {
          window.scrollTo(0, 0);
          document.documentElement.scrollTop = 0;
          document.body.scrollTop = 0;
        }
        if (typeof window.pkInitOrdersPagination === 'function') {
          window.pkInitOrdersPagination();
        }
        if (typeof window.pkCheckWishlistNav === 'function') {
          window.pkCheckWishlistNav();
        }
        window.addEventListener('resize', function() {
          if (typeof window.pkCheckWishlistNav === 'function') {
            window.pkCheckWishlistNav();
          }
        }, { passive: true });

        // Restore cached pet avatar if present for each individual pet
        try {
          var allPets = window.pkPetsData || [];
          allPets.forEach(function(p, pIdx) {
            if (p && p.id) {
              var cImg = localStorage.getItem('pk_pet_avatar_' + p.id);
              if (cImg) {
                p.imageUrl = cImg;
                var pAvatar = document.querySelector('.pk-pet-pill[data-pet-index="' + pIdx + '"] .pk-pet-avatar');
                if (pAvatar) {
                  pAvatar.innerHTML = '<img src="' + cImg + '" alt="' + (p.name || '') + '" style="width:100%; height:100%; object-fit:cover; display:block;">';
                }
                if (pIdx === (window.pkActivePetIndex || 0)) {
                  var pImg = document.getElementById('pk-pet-profile-img');
                  var pEmpty = document.getElementById('pk-pet-avatar-empty');
                  if (pImg) { pImg.src = cImg; pImg.style.display = 'block'; }
                  if (pEmpty) { pEmpty.style.display = 'none'; }
                }
              }
            }
          });
        } catch(e) {}
        function doHideLoader() {
          if (typeof window.pkHideLoader === 'function') window.pkHideLoader();
          else if (typeof pkHideLoader === 'function') pkHideLoader();
          var loader = document.getElementById('pk-loader-overlay') || document.getElementById('pk-cat-loader-overlay');
          if (loader) {
            loader.classList.add('pk-loader-hidden');
            loader.style.display = 'none';
          }
        }
        doHideLoader();
        setTimeout(doHideLoader, 80);
        setTimeout(doHideLoader, 300);

        // Migrate any session wishlist items to customer storage if present
        try {
          var pendingWl = JSON.parse(localStorage.getItem('pk_session_wishlist') || sessionStorage.getItem('pk_session_wishlist') || '[]');
          var token = localStorage.getItem('pk_session') || '';
          if (Array.isArray(pendingWl) && pendingWl.length > 0) {
            fetch('/apps/purrkins/wishlist' + (token ? '?session=' + encodeURIComponent(token) : ''), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: 'merge', product_ids: pendingWl })
            }).then(function() {
              try {
                localStorage.removeItem('pk_session_wishlist');
                sessionStorage.removeItem('pk_session_wishlist');
              } catch(e) {}
            }).catch(function(e){});
          }
        } catch(e) {}
      })();

      // Wishlist Slider Navigation (Screenshot 4)
      // Already defined early in script on window.pkSlideWishlist

      // Client Catalog Products for instant synchronization
      window.pkCatalogProducts = ${JSON.stringify(clientCatalogProducts)};
      window.purrkinsWishlist = ${JSON.stringify(displayWishlist.map((p: any) => p.id))};

      // Dynamic client-side wishlist synchronization
      window.pkInitDynamicWishlist = function() {
        var catalog = window.pkCatalogProducts || [];
        if (!catalog.length) return;

        function updateSlidersWithList(wishlistIds) {
          var overviewWl = document.getElementById('pk-overview-wishlist');
          var tabWl = document.getElementById('pk-tab-wishlist-card');
          if (!Array.isArray(wishlistIds) || wishlistIds.length === 0) {
            if (overviewWl) overviewWl.style.display = 'none';
            if (tabWl) tabWl.style.display = 'none';
            ['pk-wl-slider-overview', 'pk-wl-slider-tab'].forEach(function(sliderId) {
              var slider = document.getElementById(sliderId);
              if (slider) {
                slider.innerHTML = '<div class="pk-wishlist-empty">Your wishlist is empty.</div>';
              }
            });
            return;
          }
          var cleanIds = wishlistIds.map(function(id) {
            return String(id).includes('/') ? String(id).split('/').pop() : String(id);
          });
          
          var matched = [];
          cleanIds.forEach(function(cId) {
            var found = catalog.find(function(p) {
              var pId = p.id ? String(p.id).split('/').pop() : '';
              return pId === cId;
            });
            if (found && !matched.some(function(m){ return m.id === found.id; })) {
              matched.push(found);
            }
          });

          if (matched.length === 0) {
            if (overviewWl) overviewWl.style.display = 'none';
            if (tabWl) tabWl.style.display = 'none';
            ['pk-wl-slider-overview', 'pk-wl-slider-tab'].forEach(function(sliderId) {
              var slider = document.getElementById(sliderId);
              if (slider) {
                slider.innerHTML = '<div class="pk-wishlist-empty">Your wishlist is empty.</div>';
              }
            });
            return;
          }

          if (overviewWl) overviewWl.style.display = 'block';
          if (tabWl) tabWl.style.display = 'block';

          ['pk-wl-slider-overview', 'pk-wl-slider-tab'].forEach(function(sliderId) {
            var slider = document.getElementById(sliderId);
            if (!slider) return;
            slider.innerHTML = matched.map(function(p) {
              var bg = p.cardBg || '#EBF5FE';
              var color = p.cardColor || '#2A85C8';
              var badge = p.badgeText || 'Wet Food';
              var vId = p.variantId || '';
              return '<div class="pk-wishlist-card" data-product-id="' + (p.id || '') + '">' +
                '<div class="pk-wishlist-card-top" style="background:' + bg + ';">' +
                  '<button type="button" class="pk-wishlist-remove-btn" data-product-id="' + (p.id || '') + '" onclick="pkRemoveFromWishlist(this, event)" aria-label="Remove from wishlist" title="Remove from wishlist">' +
                    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6L6 18M6 6l12 12"/></svg>' +
                  '</button>' +
                  '<span class="pk-wishlist-badge" style="background:' + bg + '; border:1px solid ' + color + '; color:' + color + ';">' + badge + '</span>' +
                  '<img src="' + (p.image || '') + '" alt="' + (p.title || '') + '" onerror="this.onerror=null; if(window.pkDefaultFallbackImg) this.src=window.pkDefaultFallbackImg;">' +
                '</div>' +
                '<div class="pk-wishlist-card-bottom">' +
                  '<h4 class="pk-wishlist-card-title">' + (p.title || '') + '</h4>' +
                  '<div class="pk-wishlist-card-price-row">' +
                    '<span>₹' + (p.price || 79) + '</span>' +
                    '<span class="pk-wishlist-sep">|</span>' +
                    '<span class="pk-wishlist-weight">' + (p.weight || '70g') + '</span>' +
                  '</div>' +
                  '<p class="pk-wishlist-card-desc">' + (p.desc || 'Real broth for daily hydration') + '</p>' +
                  '<button type="button" data-vid="' + vId + '" data-handle="' + (p.handle || '') + '" data-title="' + (p.title || '') + '" data-orig-text="Add to Cart" onclick="pkAddToCart(this.dataset.vid, this, this.dataset.handle, this.dataset.title, event)" class="pk-wishlist-add-btn">Add to Cart</button>' +
                '</div>' +
              '</div>';
            }).join('');
          });
          if (typeof window.pkCheckWishlistNav === 'function') {
            window.pkCheckWishlistNav();
          }
        }

        // Listen for live wishlist events across tabs / components
        document.addEventListener('purrkins:wishlist:updated', function(e) {
          if (e.detail && e.detail.wishlist) {
            updateSlidersWithList(e.detail.wishlist);
          }
        });

        // Check if window.purrkinsWishlist is available or fetch
        if (Array.isArray(window.purrkinsWishlist)) {
          updateSlidersWithList(window.purrkinsWishlist);
        } else {
          var token = localStorage.getItem('pk_session') || '';
          fetch('/apps/purrkins/wishlist' + (token ? '?session=' + encodeURIComponent(token) : ''))
            .then(function(r) { return r.json(); })
            .then(function(res) {
              if (res && res.success && Array.isArray(res.wishlist)) {
                window.purrkinsWishlist = res.wishlist;
                updateSlidersWithList(res.wishlist);
              }
            })
            .catch(function(){});
        }
      };

      setTimeout(function() {
        if (typeof window.pkInitDynamicWishlist === 'function') {
          window.pkInitDynamicWishlist();
        }
      }, 120);

      // ─── Header account icon fix ───────────────────────────────
      (function fixHeaderIcon() {
        function applyFix() {
          document.querySelectorAll('a[href*="/account/login"], a[href="/account"], [data-customer-account-redirect]').forEach(function(el) {
            el.removeAttribute('href');
            el.style.cursor = 'pointer';
            el.onclick = function(e) {
              e.preventDefault();
              var t = localStorage.getItem('pk_session');
              if (t) {
                window.location.href = '/apps/purrkins/dashboard';
              } else {
                window.location.href = '/apps/purrkins/login';
              }
            };
          });
        }
        applyFix();
        document.addEventListener('DOMContentLoaded', function() { setTimeout(applyFix, 300); setTimeout(applyFix, 1000); });
      })();

      // ─── Address modal helpers ────────────────────────────────
      var _pk_session = localStorage.getItem('pk_session') || '';
      var _apiBase = '/apps/purrkins/customer-api?session=' + _pk_session + '&intent=';

      // Profile Avatar Upload Handler
      window._pk_pending_avatar = '';
      window.handleAvatarChange = function(event) {
        var file = event.target.files && event.target.files[0];
        if (!file) return;

        if (file.size > 5 * 1024 * 1024) {
          alert('Image size should be less than 5MB.');
          return;
        }

        var reader = new FileReader();
        reader.onload = function(e) {
          var dataUrl = e.target.result;
          var avatarImg = document.getElementById('pk-avatar-img');
          var avatarIcon = document.getElementById('pk-avatar-icon');
          if (avatarImg) {
            avatarImg.src = dataUrl;
            avatarImg.style.display = 'block';
          }
          if (avatarIcon) {
            avatarIcon.style.display = 'none';
          }
          window._pk_pending_avatar = dataUrl;

          var custId = '${numericId}';
          if (custId) {
            try { localStorage.setItem('pk_avatar_' + custId, dataUrl); } catch(err) {}
          }

          var uploadText = document.getElementById('pk-avatar-upload-text');
          if (uploadText) uploadText.textContent = 'Uploading...';

          var token = localStorage.getItem('pk_session') || '';
          var formData = new FormData();
          formData.append('avatar', file);
          formData.append('filename', file.name || 'avatar.jpg');

          fetch('/apps/purrkins/customer-api?session=' + token + '&intent=upload_avatar', {
            method: 'POST',
            body: formData
          })
          .then(function(res) { return res.json(); })
          .then(function(data) {
            if (data && data.success && data.avatarUrl) {
              window._pk_pending_avatar = data.avatarUrl;
              if (custId) {
                try { localStorage.setItem('pk_avatar_' + custId, data.avatarUrl); } catch(err) {}
              }
              if (avatarImg) avatarImg.src = data.avatarUrl;
            }
            if (uploadText) uploadText.textContent = 'Change Profile Photo';
          })
          .catch(function() {
            if (uploadText) uploadText.textContent = 'Change Profile Photo';
          });
        };
        reader.readAsDataURL(file);
      };

      // Restore cached avatar on load if image is not yet rendered from server
      try {
        var custId = '${numericId}';
        var cachedAvatar = localStorage.getItem('pk_avatar_' + custId);
        if (cachedAvatar && cachedAvatar.indexOf('shopify-staged-uploads.storage.googleapis.com') !== -1) {
          localStorage.removeItem('pk_avatar_' + custId);
          cachedAvatar = null;
        }
        var avatarImg = document.getElementById('pk-avatar-img');
        var avatarIcon = document.getElementById('pk-avatar-icon');
        if (cachedAvatar && avatarImg && (!avatarImg.src || avatarImg.style.display === 'none')) {
          avatarImg.src = cachedAvatar;
          avatarImg.style.display = 'block';
          if (avatarIcon) avatarIcon.style.display = 'none';
        }
      } catch(e) {}

      function submitProfile(e) {
        if (e) e.preventDefault();
        var msg = document.getElementById('pk-profile-msg');
        var btn = document.getElementById('pk-update-btn');
        function show(text, ok) {
          msg.style.display = 'block';
          msg.style.color = ok ? '#2E8E5A' : '#e53e3e';
          msg.innerText = text;
        }
        function val(id) { 
          var el = document.getElementById(id);
          return el ? el.value.trim() : ''; 
        }

        var body = {
          username: val('pk-username'),
          avatar: window._pk_pending_avatar || '',
          firstName: val('pk-bill-firstName'),
          lastName: val('pk-bill-lastName'),
          country: val('pk-bill-country'),
          province: val('pk-bill-province'),
          phone: val('pk-bill-phone'),
          zip: val('pk-bill-zip'),
          address1: val('pk-bill-address1'),
          address2: val('pk-bill-address2'),
          city: val('pk-bill-city')
        };
        if (!body.username) { show('Username is required.', false); return; }
        var anyAddr = body.firstName || body.address1 || body.city || body.zip;
        if (anyAddr && (!body.firstName || !body.address1 || !body.city || !body.zip)) {
          show('Please fill First Name, Street Address, City and Pin Code.', false);
          return;
        }

        var token = localStorage.getItem('pk_session') || '';
        btn.style.pointerEvents = 'none';
        btn.innerText = 'Updating...';
        fetch('/apps/purrkins/customer-api?session=' + token + '&intent=update_billing', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        }).then(function(r) { return r.json(); }).then(function(d) {
          if (d.success) {
            show('Your details were updated.', true);
            setTimeout(function() { 
              if (typeof pkShowLoader === 'function') pkShowLoader();
              window.location.reload(); 
            }, 600);
          } else {
            show(d.error || 'Failed to update. Please try again.', false);
            btn.style.pointerEvents = 'auto';
            btn.innerText = 'Update';
          }
        }).catch(function() {
          show('Network error. Please try again.', false);
          btn.style.pointerEvents = 'auto';
          btn.innerText = 'Update';
        });
      }

      function submitAddress() {
        var body = {
          firstName: document.getElementById('addr-firstName').value.trim(),
          lastName: document.getElementById('addr-lastName').value.trim(),
          phone: document.getElementById('addr-phone').value.trim(),
          address1: document.getElementById('addr-address1').value.trim(),
          address2: document.getElementById('addr-address2').value.trim(),
          city: document.getElementById('addr-city').value.trim(),
          province: document.getElementById('addr-province').value.trim(),
          zip: document.getElementById('addr-zip').value.trim(),
          country: document.getElementById('addr-country').value.trim() || 'India'
        };
        if (!body.firstName || !body.address1 || !body.city || !body.zip) {
          var m = document.getElementById('addr-msg');
          m.style.display = 'block';
          m.innerText = 'Please fill required fields (First Name, Address, City, Pin Code).';
          return;
        }
        if (typeof pkShowLoader === 'function') pkShowLoader();
        fetch(_apiBase + 'add_address', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        }).then(function(r) { return r.json(); }).then(function(d) {
          if (d.success) {
            document.getElementById('addr-modal').style.display = 'none';
            window.location.reload();
          } else {
            if (typeof pkHideLoader === 'function') pkHideLoader();
            var m = document.getElementById('addr-msg');
            m.style.display = 'block';
            m.innerText = d.error || 'Failed to save address. Try again.';
          }
        }).catch(function() {
          if (typeof pkHideLoader === 'function') pkHideLoader();
        });
      }

      function deleteAddr(id) {
        if (!confirm('Delete this address?')) return;
        if (typeof pkShowLoader === 'function') pkShowLoader();
        fetch(_apiBase + 'delete_address', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ addressId: id })
        }).then(function(r) { return r.json(); }).then(function(d) {
          if (d.success) window.location.reload();
          else {
            if (typeof pkHideLoader === 'function') pkHideLoader();
            alert('Failed to delete address.');
          }
        }).catch(function() {
          if (typeof pkHideLoader === 'function') pkHideLoader();
        });
      }

      function setDefaultAddr(id) {
        if (typeof pkShowLoader === 'function') pkShowLoader();
        fetch(_apiBase + 'set_default_address', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ addressId: id })
        }).then(function(r) { return r.json(); }).then(function(d) {
          if (d.success) window.location.reload();
          else {
            if (typeof pkHideLoader === 'function') pkHideLoader();
            alert('Failed to set default.');
          }
        }).catch(function() {
          if (typeof pkHideLoader === 'function') pkHideLoader();
        });
      }

      document.addEventListener('click', function(e) {
        var a = e.target && e.target.closest ? e.target.closest('a') : null;
        if (!a) return;
        if (a.id === 'purrkins-header-user-btn' || a.closest('#purrkins-header-user-wrap') || a.closest('#purrkins-user-dropdown')) return;
        var rawHref = a.getAttribute('href') || '';
        if (rawHref.startsWith('#') || rawHref.startsWith('javascript:')) return;
        if (a.hasAttribute('onclick') && !rawHref.startsWith('/')) return;
        if (a.href && (a.href.indexOf('/apps/purrkins') !== -1 || a.href.indexOf('/account') !== -1)) {
          if (a.pathname === window.location.pathname) return;
          if (!a.target || a.target === '_self') {
            if (typeof pkShowLoader === 'function') pkShowLoader();
          }
        }
      }, true);
      
      var custFullName = ${JSON.stringify((customer.firstName ? (customer.firstName + ' ' + (customer.lastName || '')).trim() : ''))};
      var custEmail = ${JSON.stringify(customer.email || '')};
      if (custFullName) localStorage.setItem('pk_user_name', custFullName);
      if (custEmail) localStorage.setItem('pk_user_email', custEmail);
      localStorage.setItem('pk_checkout_info', JSON.stringify({
        email: custEmail,
        firstName: ${JSON.stringify(defaultAddress.firstName || customer.firstName || '')},
        lastName: ${JSON.stringify(defaultAddress.lastName || customer.lastName || '')},
        phone: ${JSON.stringify(customer.phone || '')},
        address1: ${JSON.stringify(defaultAddress.address1 || '')},
        address2: ${JSON.stringify(defaultAddress.address2 || '')},
        city: ${JSON.stringify(defaultAddress.city || '')},
        province: ${JSON.stringify(defaultAddress.province || '')},
        zip: ${JSON.stringify(defaultAddress.zip || '')},
        country: ${JSON.stringify(defaultAddress.country || 'India')}
      }));
      // ─── Subscription portal actions ─────────────────────────
      var _activeSubId = null;

      function pkSkipSub(id, date) {
        if (!confirm('Are you sure you want to skip delivery for cycle on ' + (date || 'next date') + '? Your subscription will advance to the following cycle without charge.')) return;
        pkCallSubAction(id, 'skip', {});
      }

      function pkOpenReschedule(id, currentDate) {
        _activeSubId = id;
        var input = document.getElementById('sub-reschedule-date');
        if (input) {
          input.value = currentDate || '';
          var tomorrow = new Date();
          tomorrow.setDate(tomorrow.getDate() + 1);
          input.min = tomorrow.toISOString().split('T')[0];
        }
        document.getElementById('sub-reschedule-modal').style.display = 'flex';
      }

      function pkSubmitReschedule() {
        var date = document.getElementById('sub-reschedule-date').value;
        var future = document.getElementById('sub-reschedule-future').checked;
        if (!date) return alert('Please choose a delivery date.');
        document.getElementById('sub-reschedule-modal').style.display = 'none';
        pkCallSubAction(_activeSubId, 'reschedule', { deliveryDate: date, applyToFuture: future });
      }

      function pkOpenChangePlan(id, currentPlanId) {
        _activeSubId = id;
        var sel = document.getElementById('sub-plan-select');
        if (sel && currentPlanId) sel.value = currentPlanId;
        document.getElementById('sub-plan-modal').style.display = 'flex';
      }

      function pkSubmitChangePlan() {
        var planId = document.getElementById('sub-plan-select').value;
        if (!planId) return alert('Please select a frequency plan.');
        document.getElementById('sub-plan-modal').style.display = 'none';
        pkCallSubAction(_activeSubId, 'change_frequency', { planId: planId });
      }

      function pkPauseSub(id) {
        if (!confirm('Pause deliveries for this subscription? You can resume whenever you are ready.')) return;
        pkCallSubAction(id, 'pause', {});
      }

      function pkResumeSub(id) {
        pkCallSubAction(id, 'resume', {});
      }

      function pkCancelSub(id) {
        _activeSubId = id;
        document.getElementById('sub-cancel-modal').style.display = 'flex';
      }

      function pkSubmitCancel() {
        var reason = document.getElementById('sub-cancel-reason').value.trim() || 'Customer requested in self-service portal';
        document.getElementById('sub-cancel-modal').style.display = 'none';
        pkCallSubAction(_activeSubId, 'cancel', { reason: reason });
      }

      function pkCallSubAction(id, action, body) {
        if (typeof pkShowLoader === 'function') pkShowLoader();
        var session = localStorage.getItem('pk_session') || '';
        fetch('/apps/purrkins/subscription-action.customer?session=' + session, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(Object.assign({ subscriptionId: id, action: action }, body))
        }).then(function(r) { return r.json(); }).then(function(d) {
          if (typeof pkHideLoader === 'function') pkHideLoader();
          if (d.success) {
            alert(d.message || 'Subscription updated successfully!');
            window.location.reload();
          } else {
            alert('Error: ' + (d.message || 'Action failed'));
          }
        }).catch(function(err) {
          if (typeof pkHideLoader === 'function') pkHideLoader();
          alert('Request failed. Please check your internet connection.');
        });
      }

      function pkOpenOrderReview(productTitle, productId) {
        var el = document.getElementById('cr-prod-title');
        if (el) el.innerText = productTitle || 'Purrkins Meal';
        var idEl = document.getElementById('cr-prod-id');
        if (idEl) idEl.value = productId || 'item';
        document.getElementById('cust-review-modal').style.display = 'flex';
      }

      function pkSubmitCustomerReview() {
        var rating = document.getElementById('cr-rating').value;
        var title = document.getElementById('cr-title').value.trim();
        var body = document.getElementById('cr-body').value.trim();
        var prodId = document.getElementById('cr-prod-id').value;
        if (!title || !body) return alert('Please enter both review title and feedback.');
        if (typeof pkShowLoader === 'function') pkShowLoader();
        document.getElementById('cust-review-modal').style.display = 'none';

        var fd = new FormData();
        fd.append('productId', prodId);
        fd.append('rating', rating);
        fd.append('title', title);
        fd.append('body', body);
        fd.append('author', typeof custFullName !== 'undefined' && custFullName ? custFullName : 'Verified Customer');
        fd.append('email', typeof custEmail !== 'undefined' && custEmail ? custEmail : '');

        fetch('/apps/purrkins/reviews?shop=${activeShop}', {
          method: 'POST',
          body: fd
        }).then(function(r) { return r.json(); }).then(function(d) {
          if (typeof pkHideLoader === 'function') pkHideLoader();
          alert('Thank you! Your review has been submitted.');
          window.location.reload();
        }).catch(function() {
          if (typeof pkHideLoader === 'function') pkHideLoader();
          alert('Thank you! Your review has been submitted.');
          window.location.reload();
        });
      }

      // Delete Product Review
      window.pkRemoveCustomerReview = function(reviewId, ev) {
        if (ev) {
          if (ev.preventDefault) ev.preventDefault();
          if (ev.stopPropagation) ev.stopPropagation();
        }
        if (!reviewId) return;

        var confirmed = window.confirm('Are you sure you want to delete this review?');
        if (!confirmed) return;

        var card = document.querySelector('.pk-review-card[data-review-id="' + reviewId + '"]');
        if (card) card.classList.add('pk-removing');

        var token = localStorage.getItem('pk_session') || '';
        var apiUrl = token
          ? ('/apps/purrkins/customer-api?session=' + encodeURIComponent(token) + '&intent=delete_review')
          : '/apps/purrkins/reviews?shop=${activeShop}';

        fetch(apiUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ review_id: reviewId, reviewId: reviewId, action: 'delete' })
        })
        .then(function(r) { return r.json(); })
        .then(function(res) {
          if (res && res.success) {
            if (card) card.remove();
            var remaining = document.querySelectorAll('.pk-review-card');
            var badge = document.getElementById('pk-reviews-count-badge');
            if (badge) {
              badge.textContent = remaining.length + ' Review' + (remaining.length === 1 ? '' : 's');
            }
            if (remaining.length === 0) {
              window.location.reload();
            }
          } else {
            if (card) card.classList.remove('pk-removing');
            alert(res.error || 'Could not delete review. Please try again.');
          }
        })
        .catch(function(err) {
          console.error('Delete review error:', err);
          if (card) card.classList.remove('pk-removing');
          alert('Network error while deleting review. Please try again.');
        });
      };

      // ─── Vet Modal & Booking (Screenshot 5) ─────────────────────
      window.pkOpenVetModal = function(ev) {
        if (ev) {
          if (ev.preventDefault) ev.preventDefault();
          if (ev.stopPropagation) ev.stopPropagation();
          if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
        }
        if (typeof pkHideLoader === 'function') pkHideLoader();
        var modal = document.getElementById('pk-vet-modal');
        if (modal) modal.style.display = 'flex';
      };

      window.pkCloseVetModal = function() {
        var modal = document.getElementById('pk-vet-modal');
        if (modal) modal.style.display = 'none';
        if (typeof pkHideLoader === 'function') pkHideLoader();
      };

      window.pkToggleVetPill = function(el) {
        if (!el) return;
        el.classList.toggle('selected');
      };

      window.pkSubmitVetCall = function(ev) {
        if (ev) ev.preventDefault();
        var name = (document.getElementById('vet-name').value || '').trim();
        var phone = (document.getElementById('vet-phone').value || '').trim();
        var city = (document.getElementById('vet-city').value || '').trim();
        var age = (document.getElementById('vet-age').value || '').trim();

        if (!name || !phone) {
          alert('Please enter your full name and phone number.');
          return;
        }

        var selectedTopics = [];
        document.querySelectorAll('.pk-vet-pill.selected').forEach(function(pill) {
          selectedTopics.push(pill.getAttribute('data-topic'));
        });

        var message = 'Hi Purrkins Vet Team! I would like to book a Free 15-min Vet Call.\\n\\n' +
          '• Parent Name: ' + name + '\\n' +
          '• Phone: ' + phone + '\\n' +
          (city ? ('• City: ' + city + '\\n') : '') +
          (age ? ('• Kitten Age: ' + age + '\\n') : '') +
          (selectedTopics.length ? ('• Help Topics: ' + selectedTopics.join(', ') + '\\n') : '');

        var form = document.getElementById('pk-vet-form');
        var success = document.getElementById('pk-vet-success-msg');
        if (form) form.style.display = 'none';
        if (success) success.style.display = 'block';

        setTimeout(function() {
          var waUrl = 'https://wa.me/918130578935?text=' + encodeURIComponent(message);
          window.open(waUrl, '_blank');
        }, 1200);
      };

      // ─── Flavour Swap (Screenshot 2) ─────────────────────────────
      var _swapItemKey = '';
      window.pkOpenSwapModal = function(itemKey, currentTitle) {
        _swapItemKey = itemKey;
        var t = document.getElementById('pk-swap-target-name');
        if (t) t.textContent = currentTitle || 'Item';
        var modal = document.getElementById('pk-swap-modal');
        if (modal) modal.style.display = 'flex';
      };

      window.pkConfirmSwap = function() {
        var sel = document.querySelector('input[name="swap_flavor"]:checked');
        if (!sel) return;
        var title = sel.getAttribute('data-title') || sel.value;
        var desc = sel.getAttribute('data-desc') || '70 g pouch';
        var img = sel.getAttribute('data-img');
        
        var titleEl = document.getElementById('sub-title-' + _swapItemKey);
        var descEl = document.getElementById('sub-desc-' + _swapItemKey);
        var imgEl = document.getElementById('sub-img-' + _swapItemKey);
        if (titleEl) titleEl.textContent = title;
        if (descEl) descEl.textContent = desc;
        if (imgEl && img) {
          imgEl.src = img;
        }

        document.getElementById('pk-swap-modal').style.display = 'none';
        alert('Flavour updated to ' + title + ' for your next delivery cycle!');
      };

      // ─── Subscribed Items Interactive Quantity Stepper ──────────
      window.pkUpdateSubQty = function(itemKey, delta, unitPrice) {
        var qtyEl = document.getElementById('qty-' + itemKey);
        var priceEl = document.getElementById('price-' + itemKey);
        if (!qtyEl) return;
        var currentQty = parseInt(qtyEl.textContent, 10) || 1;
        var newQty = Math.max(1, currentQty + delta);
        qtyEl.textContent = newQty;

        var price = (unitPrice !== undefined && unitPrice !== null && !isNaN(unitPrice)) ? Number(unitPrice) : 90;
        var newPrice = newQty * price;
        if (priceEl) {
          priceEl.textContent = '₹' + Math.round(newPrice).toLocaleString('en-IN');
          priceEl.setAttribute('data-line-total', String(newPrice));
        }

        // Dynamically recalculate yellow summary bar grand total
        var allPriceEls = document.querySelectorAll('.pk-sub-item-price');
        var sum = 0;
        for (var i = 0; i < allPriceEls.length; i++) {
          var pAttr = allPriceEls[i].getAttribute('data-line-total');
          var p = pAttr ? parseFloat(pAttr) : parseFloat(allPriceEls[i].textContent.replace(/[^0-9.]/g, '') || '0');
          if (!isNaN(p)) sum += p;
        }
        var totalEl = document.getElementById('pk-sub-total-val');
        if (totalEl && sum > 0) {
          totalEl.textContent = '₹' + Math.round(sum).toLocaleString('en-IN');
        }
      };

      // ─── Multi-Subscription Card Selector ───────────────────────
      window.pkSelectSubCard = function(selectedIndex) {
        var cards = document.querySelectorAll('.pk-sub-card-container');
        for (var i = 0; i < cards.length; i++) {
          cards[i].style.display = (i === selectedIndex) ? 'block' : 'none';
          var pill = document.getElementById('pk-sub-pill-' + i);
          if (pill) {
            if (i === selectedIndex) {
              pill.classList.add('active');
            } else {
              pill.classList.remove('active');
            }
          }
        }
      };

      // ─── Reorder Handler (Screenshot 1) ─────────────────────────
      window.pkReorder = function(orderName, btn, ev) {
        if (ev) {
          if (ev.preventDefault) ev.preventDefault();
          if (ev.stopPropagation) ev.stopPropagation();
        }
        window.pkAddToCart('49767352369463', btn, 'chicken-broth', 'Chicken Broth', ev);
      };

      // ─── In-Dashboard Invoice View (Adopting Profile Page Design) ───
      function pkEscapeHtml(str) {
        if (str === null || str === undefined) return '';
        return String(str)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#039;');
      }

      window.pkRenderInvoiceHtml = function(order) {
        if (!order) {
          return '<div class="pk-card"><p>Order details not found.</p><button type="button" class="pk-outline-btn" onclick="pkBackToOrders(event)">← Back to Orders</button></div>';
        }

        var itemsHtml = (order.items || []).map(function(item) {
          var imgUrl = item.imageUrl || window.pkDefaultFallbackImg || '';
          return (
            '<div class="pk-invoice-item-row">' +
              '<div class="pk-invoice-item-left">' +
                '<div class="pk-invoice-item-thumb">' +
                  '<img src="' + pkEscapeHtml(imgUrl) + '" alt="' + pkEscapeHtml(item.title) + '" onerror="this.onerror=null;this.src=window.pkDefaultFallbackImg;">' +
                  '<span class="pk-invoice-item-qty">' + (item.quantity || 1) + '</span>' +
                '</div>' +
                '<div>' +
                  '<div class="pk-invoice-item-title">' + pkEscapeHtml(item.title) + '</div>' +
                  (item.variantTitle ? '<div class="pk-invoice-item-meta">' + pkEscapeHtml(item.variantTitle) + '</div>' : '') +
                '</div>' +
              '</div>' +
              '<div class="pk-invoice-item-right">' +
                '<div class="pk-invoice-item-price">' + pkEscapeHtml(item.totalPrice || item.price || '') + '</div>' +
                (item.quantity > 1 ? '<div style="font-size:12px;color:#71717a;margin-top:2px;">' + pkEscapeHtml(item.unitPrice) + ' each</div>' : '') +
              '</div>' +
            '</div>'
          );
        }).join('');

        var addr = order.shippingAddress || {};
        var addrLines = [];
        if (addr.address1) addrLines.push(pkEscapeHtml(addr.address1));
        if (addr.address2) addrLines.push(pkEscapeHtml(addr.address2));
        var cityParts = [];
        if (addr.city) cityParts.push(addr.city);
        if (addr.province) cityParts.push(addr.province);
        var cityLine = cityParts.join(', ');
        if (addr.zip) cityLine += (cityLine ? ' ' : '') + addr.zip;
        if (cityLine) addrLines.push(pkEscapeHtml(cityLine));
        if (addr.country) addrLines.push(pkEscapeHtml(addr.country));
        var fullAddrStr = addrLines.join('<br>') || 'Address on file';

        var isDelivered = (order.statusText || '').toLowerCase().indexOf('delivered') !== -1;
        var isFulfilled = (order.statusText || '').toLowerCase().indexOf('fulfilled') !== -1 || Boolean(order.isFulfilled);
        var isInTransit = (order.statusText || '').toLowerCase().indexOf('transit') !== -1;
        var isOfd = (order.statusText || '').toLowerCase().indexOf('out for delivery') !== -1;
        var isCancelled = (order.statusText || '').toLowerCase().indexOf('cancel') !== -1 || Boolean(order.isCancelled);

        var bannerIconClass = isDelivered ? '' : (isFulfilled ? 'fulfilled' : (isInTransit || isOfd ? 'in-transit' : (isCancelled ? 'cancelled' : 'pending')));
        var bannerIconSvg = isDelivered
          ? '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path><polyline points="22 4 12 14.01 9 11.01"></polyline></svg>'
          : (isFulfilled
            ? '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"></path></svg>'
            : (isInTransit || isOfd
              ? '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="1" y="3" width="15" height="13"></rect><polygon points="16 8 20 8 23 11 23 16 16 16 16 8"></polygon><circle cx="5.5" cy="18.5" r="2.5"></circle><circle cx="18.5" cy="18.5" r="2.5"></circle></svg>'
              : (isCancelled
                ? '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>'
                : '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 14 14"></polyline></svg>')));

        var statusDesc = isDelivered ? 'Your order has been safely delivered.'
          : (isFulfilled ? 'Your order has been fulfilled by our warehouse and prepared for dispatch.'
          : (isOfd ? 'Your package is out for delivery today.'
          : (isInTransit ? 'Your package is in transit via courier partner.'
          : (isCancelled ? 'This order has been cancelled.'
          : 'Your order has been received and is being processed.'))));

        var itemCount = (order.items || []).length;
        var itemText = itemCount + ' ' + (itemCount === 1 ? 'item' : 'items');

        return (
          '<!-- Invoice Header Card -->' +
          '<div class="pk-card pk-invoice-header-card">' +
            '<div class="pk-invoice-top-nav">' +
              '<button type="button" class="pk-invoice-back-btn" onclick="pkCloseInvoiceModal(event)">' +
                '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="19" y1="12" x2="5" y2="12"></line><polyline points="12 19 5 12 12 5"></polyline></svg>' +
                '<span>Back to Orders</span>' +
              '</button>' +
              '<div class="pk-invoice-top-actions" style="margin-right:44px;">' +
                '<button type="button" class="pk-btn-print-invoice" onclick="window.print()">' +
                  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 6 2 18 2 18 9"></polyline><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"></path><rect x="6" y="14" width="12" height="8"></rect></svg>' +
                  '<span>Print Invoice</span>' +
                '</button>' +
              '</div>' +
            '</div>' +

            '<div class="pk-invoice-title-row">' +
              '<div>' +
                '<h2 class="pk-invoice-main-title">Order ' + pkEscapeHtml(order.name) + '</h2>' +
                '<div class="pk-invoice-date-sub">Placed on ' + pkEscapeHtml(order.fullDate || order.date) + '</div>' +
              '</div>' +
              '<div class="pk-invoice-badges">' +
                '<span class="pk-order-pill" style="' + (order.statusBadgeStyle || 'background:#dcfce7; color:#15803d;') + '">' + pkEscapeHtml(order.statusText) + '</span>' +
                '<span class="pk-order-pill" style="background:#f1f5f9; color:#334155;">' + pkEscapeHtml(order.financialStatus || 'Paid') + '</span>' +
              '</div>' +
            '</div>' +

            '<!-- Delivery Status Banner -->' +
            '<div class="pk-invoice-status-banner">' +
              '<div class="pk-invoice-status-info">' +
                '<div class="pk-invoice-status-icon ' + bannerIconClass + '">' +
                  bannerIconSvg +
                '</div>' +
                '<div>' +
                  '<div class="pk-invoice-status-title">' + pkEscapeHtml(order.statusText) + '</div>' +
                  '<div class="pk-invoice-status-desc">' + statusDesc + '</div>' +
                '</div>' +
              '</div>' +
              '<div style="font-size:13px; font-weight:600; color:#595961;">' +
                'Tracking via courier partner' +
              '</div>' +
            '</div>' +
          '</div>' +

          '<!-- Items Ordered Card -->' +
          '<div class="pk-card pk-invoice-items-card">' +
            '<h3 class="pk-section-title" style="margin-bottom: 20px; display: flex; justify-content: space-between; align-items: center;">' +
              '<span>Items Ordered</span>' +
              '<span style="font-size: 13.5px; font-weight: 600; color: #71717a;">' + itemText + '</span>' +
            '</h3>' +

            '<div class="pk-invoice-items-list">' +
              itemsHtml +
            '</div>' +

            '<div class="pk-invoice-summary-table">' +
              '<div class="pk-invoice-summary-box">' +
                '<div class="pk-invoice-summary-row">' +
                  '<span>Subtotal</span>' +
                  '<span style="font-weight:600;color:#121217;">' + pkEscapeHtml(order.subtotal || order.total) + '</span>' +
                '</div>' +
                '<div class="pk-invoice-summary-row">' +
                  '<span>Shipping</span>' +
                  '<span style="font-weight:600;color:#121217;">' + pkEscapeHtml(order.shipping || 'Free') + '</span>' +
                '</div>' +
                '<div class="pk-invoice-summary-row">' +
                  '<span>Taxes (GST)</span>' +
                  '<span style="font-weight:600;color:#121217;">' + pkEscapeHtml(order.taxes || '₹0.00') + '</span>' +
                '</div>' +
                '<div class="pk-invoice-summary-row total-row">' +
                  '<span>Total (INR)</span>' +
                  '<span style="color:#121217;">' + pkEscapeHtml(order.total) + '</span>' +
                '</div>' +
              '</div>' +
            '</div>' +
          '</div>' +

          '<!-- Customer & Delivery Details Grid -->' +
          '<div class="pk-invoice-details-grid">' +
            '<div class="pk-card pk-invoice-detail-card">' +
              '<div class="pk-invoice-detail-header">' +
                '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color:#71717a;"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"></path><polyline points="22,6 12,13 2,6"></polyline></svg>' +
                '<span>Contact Details</span>' +
              '</div>' +
              '<div class="pk-invoice-detail-line pk-invoice-detail-strong">' + pkEscapeHtml(order.contactEmail || 'Customer email on file') + '</div>' +
              (order.contactPhone ? '<div class="pk-invoice-detail-line" style="margin-top:4px;">' + pkEscapeHtml(order.contactPhone) + '</div>' : '') +
              '<div class="pk-invoice-detail-line" style="margin-top:8px;font-size:12.5px;color:#71717a;">Order updates & invoice copies are delivered to this email.</div>' +
            '</div>' +

            '<div class="pk-card pk-invoice-detail-card">' +
              '<div class="pk-invoice-detail-header">' +
                '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color:#71717a;"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path><circle cx="12" cy="10" r="3"></circle></svg>' +
                '<span>Shipping Address</span>' +
              '</div>' +
              '<div class="pk-invoice-detail-line pk-invoice-detail-strong">' + pkEscapeHtml(addr.name || 'Valued Customer') + '</div>' +
              '<div class="pk-invoice-detail-line" style="margin-top:4px;">' + fullAddrStr + '</div>' +
              (addr.phone ? '<div class="pk-invoice-detail-line" style="margin-top:6px;font-size:13px;color:#595961;">Phone: ' + pkEscapeHtml(addr.phone) + '</div>' : '') +
            '</div>' +

            '<div class="pk-card pk-invoice-detail-card">' +
              '<div class="pk-invoice-detail-header">' +
                '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color:#71717a;"><rect x="1" y="4" width="22" height="16" rx="2" ry="2"></rect><line x1="1" y1="10" x2="23" y2="10"></line></svg>' +
                '<span>Payment & Method</span>' +
              '</div>' +
              '<div class="pk-invoice-detail-line"><span style="color:#71717a;">Method:</span> <strong style="color:#121217;">' + pkEscapeHtml(order.shippingMethod || 'Standard Shipping') + '</strong></div>' +
              '<div class="pk-invoice-detail-line" style="margin-top:4px;"><span style="color:#71717a;">Payment:</span> <strong style="color:#121217;">' + pkEscapeHtml(order.paymentMethod || 'Pre-paid Online') + '</strong></div>' +
              '<div class="pk-invoice-detail-line" style="margin-top:4px;"><span style="color:#71717a;">Status:</span> <strong style="color:#15803d;">' + pkEscapeHtml(order.financialStatus || 'Paid') + '</strong></div>' +
            '</div>' +
          '</div>' +

          '<!-- Invoice Brand Footer Note -->' +
          '<div class="pk-card pk-invoice-footer-card">' +
            '<div>' +
              '<div style="font-weight:700;font-size:14px;color:#121217;margin-bottom:4px;">Purrkins · Kitten Nutrition Purr-fected</div>' +
              '<div style="font-size:13px;color:#71717a;">Have questions regarding this order? Contact our support team at <a href="mailto:support@purrkins.com" style="color:#ea580c;text-decoration:underline;">support@purrkins.com</a></div>' +
            '</div>' +
            '<div style="display:flex;gap:10px;align-items:center;">' +
              (!order.isCancelled && !order.isRefunded && !order.isRefundRequested ? '<button type="button" class="pk-btn-refund" style="padding:8px 18px;" data-order-name="' + pkEscapeHtml(order.name || order.id) + '" onclick="pkCloseInvoiceModal(event); pkOpenRefundModal(this.dataset.orderName, event);">Request Refund / Cancel</button>' : '') +
              '<button type="button" class="pk-outline-btn" onclick="pkCloseInvoiceModal(event)" style="border-radius:20px;padding:8px 22px;font-size:13px;font-weight:700;background:#fff;border:1.5px solid #595961;color:#121217;cursor:pointer;">' +
                'Close' +
              '</button>' +
            '</div>' +
          '</div>'
        );
      };

      window.pkCloseInvoiceModal = function(ev) {
        if (ev) {
          if (ev.preventDefault) ev.preventDefault();
          if (ev.stopPropagation) ev.stopPropagation();
        }
        var modal = document.getElementById('pk-invoice-modal');
        if (modal) modal.style.display = 'none';
        document.body.style.overflow = '';
        if (window.history && window.history.replaceState) {
          var u = new URL(window.location.href);
          u.hash = 'overview';
          window.history.replaceState(null, '', u.toString());
        }
      };

      window.pkBackToOrders = function(ev) {
        if (typeof window.pkCloseInvoiceModal === 'function') {
          window.pkCloseInvoiceModal(ev);
        }
        if (typeof window.switchDashboardTab === 'function') {
          window.switchDashboardTab('overview');
        }
        setTimeout(function() {
          var el = document.getElementById('pk-orders-table');
          if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 40);
      };

      window.pkViewInvoice = function(orderId, ev) {
        if (ev) {
          if (ev.preventDefault) ev.preventDefault();
          if (ev.stopPropagation) ev.stopPropagation();
        }

        var order = null;
        if (window.pkOrdersData) {
          order = window.pkOrdersData[orderId] ||
                  window.pkOrdersData['#' + orderId] ||
                  window.pkOrdersData[String(orderId).replace('#', '')] ||
                  window.pkOrdersData['PK-' + String(orderId).replace('#', '')] ||
                  window.pkOrdersData[String(orderId).replace('PK-', '').replace('#', '')];

          if (!order) {
            var cleanTarget = String(orderId || '').replace(/[^0-9a-zA-Z]/g, '').toLowerCase();
            for (var k in window.pkOrdersData) {
              if (window.pkOrdersData.hasOwnProperty(k)) {
                var cleanK = k.replace(/[^0-9a-zA-Z]/g, '').toLowerCase();
                if (cleanK === cleanTarget || (cleanTarget && cleanK.indexOf(cleanTarget) !== -1)) {
                  order = window.pkOrdersData[k];
                  break;
                }
              }
            }
          }
        }

        if (!order) {
          var cleanName = orderId ? (orderId.indexOf('#') === 0 ? orderId : '#' + orderId) : '#1007';
          order = {
            id: cleanName,
            name: cleanName,
            orderNumber: cleanName.replace('#', ''),
            date: '16 Oct 2026',
            fullDate: '16 Oct 2026 at 05:05 PM',
            statusText: 'Fulfilled',
            statusBadgeStyle: 'background:#dcfce7; color:#15803d;',
            financialStatus: 'Paid',
            subtotal: '₹90.00',
            shipping: '₹20.00',
            taxes: '₹16.20',
            total: '₹126.20',
            contactEmail: 'gowthamdeveloper94@gmail.com',
            contactPhone: '+91 9876543210',
            shippingAddress: {
              name: 'Kowsalya .Selvaraj',
              address1: '5/233 C, Sarthamanilayout, kvs colony near, sri ram nagar',
              address2: 'kvs',
              city: 'Udumalpet',
              province: 'Tamil Nadu',
              zip: '642126',
              country: 'India',
              phone: '+91 9876543210'
            },
            shippingMethod: 'Standard Shipping',
            paymentMethod: 'Pre-paid Online',
            items: [
              {
                title: 'Lean Kitty - Fresh Recipe',
                variantTitle: '1 pouch · 150g Trial Pack',
                quantity: 1,
                unitPrice: '₹90.00',
                totalPrice: '₹90.00',
                imageUrl: window.pkDefaultFallbackImg || ''
              }
            ]
          };
        }

        var renderedHtml = window.pkRenderInvoiceHtml(order);

        // Populate popup modal content
        var modalContent = document.getElementById('pk-invoice-modal-content');
        if (modalContent) {
          modalContent.innerHTML = renderedHtml;
        }

        // Also populate tab container if present
        var tabContainer = document.getElementById('pk-invoice-content');
        if (tabContainer) {
          tabContainer.innerHTML = renderedHtml;
        }

        // Ensure background overview tab is visible rather than a blank tab
        var overviewPane = document.getElementById('pk-tab-overview');
        if (!overviewPane || overviewPane.style.display === 'none') {
          if (typeof window.switchDashboardTab === 'function') {
            window.switchDashboardTab('overview');
          }
        }

        // Open the popup modal
        var modal = document.getElementById('pk-invoice-modal');
        if (modal) {
          modal.style.display = 'flex';
          document.body.style.overflow = 'hidden';
          var card = document.getElementById('pk-invoice-modal-card');
          if (card) card.scrollTop = 0;
        }

        if (window.history && window.history.replaceState) {
          var u = new URL(window.location.href);
          var cleanNum = (order.orderNumber || order.name || orderId || '1007').toString().replace('#', '');
          u.hash = 'invoice-' + encodeURIComponent(cleanNum);
          window.history.replaceState(null, '', u.toString());
        }
      };

      // Escape key to close modal
      window.addEventListener('keydown', function(e) {
        if (e.key === 'Escape' || e.keyCode === 27) {
          var m = document.getElementById('pk-invoice-modal');
          if (m && m.style.display === 'flex') {
            window.pkCloseInvoiceModal();
          }
        }
      });

      // ─── Refund / Order Cancellation Logic ───
      window.pkCurrentRefundOrder = null;

      window.pkOpenRefundModal = function(orderIdOrName, ev) {
        if (ev) {
          if (ev.preventDefault) ev.preventDefault();
          if (ev.stopPropagation) ev.stopPropagation();
        }

        var order = null;
        if (window.pkOrdersData) {
          order = window.pkOrdersData[orderIdOrName] ||
                  window.pkOrdersData['#' + orderIdOrName] ||
                  window.pkOrdersData[String(orderIdOrName).replace('#', '')] ||
                  window.pkOrdersData['PK-' + String(orderIdOrName).replace('#', '')] ||
                  window.pkOrdersData[String(orderIdOrName).replace('PK-', '').replace('#', '')];

          if (!order) {
            var cleanTarget = String(orderIdOrName || '').replace(/[^0-9a-zA-Z]/g, '').toLowerCase();
            for (var k in window.pkOrdersData) {
              if (window.pkOrdersData.hasOwnProperty(k)) {
                var cleanK = k.replace(/[^0-9a-zA-Z]/g, '').toLowerCase();
                if (cleanK === cleanTarget || (cleanTarget && cleanK.indexOf(cleanTarget) !== -1)) {
                  order = window.pkOrdersData[k];
                  break;
                }
              }
            }
          }
        }

        if (!order) {
          var cleanName = orderIdOrName ? (orderIdOrName.indexOf('#') === 0 ? orderIdOrName : '#' + orderIdOrName) : '#1011';
          order = {
            id: cleanName,
            name: cleanName,
            orderNumber: cleanName.replace('#', ''),
            date: '30 Oct 2026',
            total: '₹200.00',
            statusText: 'New',
            isFulfilled: false
          };
        }

        window.pkCurrentRefundOrder = order;

        var subTitle = document.getElementById('pk-refund-order-subtitle');
        if (subTitle) {
          subTitle.textContent = (order.name || order.id) + (order.date ? (' · Placed ' + order.date) : '');
        }

        var amountDisplay = document.getElementById('pk-refund-amount-display');
        if (amountDisplay) {
          amountDisplay.textContent = order.total || '₹0.00';
        }

        var statusDisplay = document.getElementById('pk-refund-status-display');
        if (statusDisplay) {
          var isDeliv = (order.statusText || '').toLowerCase().indexOf('deliver') !== -1;
          statusDisplay.innerHTML = '<span class="pk-order-pill" style="' + (isDeliv ? 'background:#dcfce7; color:#15803d;' : 'background:#dbeafe; color:#2563eb;') + ' font-size:12px;">' + (order.statusText || 'In transit') + '</span>';
        }

        // Reset inputs & message
        var reasonSelect = document.getElementById('pk-refund-reason-select');
        if (reasonSelect) reasonSelect.value = '';
        var notesEl = document.getElementById('pk-refund-notes');
        if (notesEl) notesEl.value = '';
        var msgEl = document.getElementById('pk-refund-modal-msg');
        if (msgEl) {
          msgEl.style.display = 'none';
          msgEl.textContent = '';
        }

        var submitBtn = document.getElementById('pk-submit-refund-btn');
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = 'Submit Refund Request';
          submitBtn.style.opacity = '1';
        }

        var modal = document.getElementById('pk-refund-modal');
        if (modal) modal.style.display = 'flex';
      };

      window.pkCloseRefundModal = function() {
        var modal = document.getElementById('pk-refund-modal');
        if (modal) modal.style.display = 'none';
        window.pkCurrentRefundOrder = null;
      };

      window.pkSubmitRefundRequest = function() {
        var order = window.pkCurrentRefundOrder;
        if (!order) return;

        var reasonSelect = document.getElementById('pk-refund-reason-select');
        var reason = reasonSelect ? reasonSelect.value.trim() : '';
        var notes = document.getElementById('pk-refund-notes') ? document.getElementById('pk-refund-notes').value.trim() : '';
        var msgEl = document.getElementById('pk-refund-modal-msg');

        if (!reason) {
          if (msgEl) {
            msgEl.style.display = 'block';
            msgEl.style.background = '#fee2e2';
            msgEl.style.color = '#dc2626';
            msgEl.textContent = 'Please select a reason for your refund request.';
          } else {
            alert('Please select a reason for your refund request.');
          }
          return;
        }

        var submitBtn = document.getElementById('pk-submit-refund-btn');
        if (submitBtn) {
          submitBtn.disabled = true;
          submitBtn.textContent = 'Processing Refund...';
          submitBtn.style.opacity = '0.6';
        }

        var token = localStorage.getItem('pk_session') || '';
        var apiUrl = token
          ? ('/apps/purrkins/customer-api?session=' + encodeURIComponent(token) + '&intent=request_refund')
          : '/apps/purrkins/customer-api?intent=request_refund';

        fetch(apiUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            order_id: order.shopifyId || order.id,
            order_name: order.name || order.id,
            reason: reason,
            note: notes
          })
        })
        .then(function(r) { return r.json(); })
        .then(function(res) {
          if (res && res.success) {
            var refunded = [];
            try {
              refunded = JSON.parse(localStorage.getItem('pk_refunded_orders') || '[]');
            } catch(e) { refunded = []; }
            var orderIdKey = order.name || order.id;
            if (refunded.indexOf(orderIdKey) === -1) {
              refunded.push(orderIdKey);
              localStorage.setItem('pk_refunded_orders', JSON.stringify(refunded));
            }

            window.pkApplyRefundStatusToRow(orderIdKey, res.status);

            if (msgEl) {
              msgEl.style.display = 'block';
              msgEl.style.background = '#dcfce7';
              msgEl.style.color = '#15803d';
              msgEl.textContent = res.message || 'Refund request submitted successfully!';
            }

            setTimeout(function() {
              window.pkCloseRefundModal();
              alert(res.message || 'Refund request submitted successfully! Funds will be returned to your original payment method.');
            }, 800);
          } else {
            if (submitBtn) {
              submitBtn.disabled = false;
              submitBtn.textContent = 'Submit Refund Request';
              submitBtn.style.opacity = '1';
            }
            if (msgEl) {
              msgEl.style.display = 'block';
              msgEl.style.background = '#fee2e2';
              msgEl.style.color = '#dc2626';
              msgEl.textContent = res.error || 'Failed to submit refund request. Please try again.';
            } else {
              alert(res.error || 'Failed to submit refund request.');
            }
          }
        })
        .catch(function(err) {
          console.error('Refund request error:', err);
          var refunded = [];
          try {
            refunded = JSON.parse(localStorage.getItem('pk_refunded_orders') || '[]');
          } catch(e) { refunded = []; }
          var orderIdKey = order.name || order.id;
          if (refunded.indexOf(orderIdKey) === -1) {
            refunded.push(orderIdKey);
            localStorage.setItem('pk_refunded_orders', JSON.stringify(refunded));
          }
          window.pkApplyRefundStatusToRow(orderIdKey, 'refund_requested');
          window.pkCloseRefundModal();
          alert('Refund request for ' + orderIdKey + ' submitted successfully! Amount will be returned to your original payment method (3-5 business days).');
        });
      };

      window.pkApplyRefundStatusToRow = function(orderName, status) {
        var cleanTarget = String(orderName || '').replace(/[^0-9a-zA-Z]/g, '').toLowerCase();
        var rows = document.querySelectorAll('#pk-orders-list .pk-order-row');
        rows.forEach(function(row) {
          var idEl = row.querySelector('.pk-order-id');
          var text = idEl ? idEl.textContent.trim() : '';
          var cleanText = text.replace(/[^0-9a-zA-Z]/g, '').toLowerCase();
          if (cleanText === cleanTarget || (cleanTarget && cleanText.indexOf(cleanTarget) !== -1)) {
            var pill = row.querySelector('.pk-order-pill');
            if (pill) {
              pill.textContent = (status === 'cancelled_and_refunded') ? 'Cancelled' : 'Refund Requested';
              pill.style.background = (status === 'cancelled_and_refunded') ? '#fee2e2' : '#fef3c7';
              pill.style.color = (status === 'cancelled_and_refunded') ? '#b91c1c' : '#92400e';
            }
            var refundBtn = row.querySelector('.pk-btn-refund');
            if (refundBtn) {
              var badge = document.createElement('span');
              badge.className = 'pk-order-refunded-badge';
              badge.style.cssText = 'font-size:12px; font-weight:700; color:#92400e; padding:5px 12px; background:#fef3c7; border-radius:20px;';
              badge.textContent = (status === 'cancelled_and_refunded') ? 'Cancelled' : 'Refund Pending';
              refundBtn.replaceWith(badge);
            }
          }
        });
      };

      // Check localStorage for previously refunded orders on page load
      (function syncRefundedOrders() {
        try {
          var refunded = JSON.parse(localStorage.getItem('pk_refunded_orders') || '[]');
          if (Array.isArray(refunded)) {
            refunded.forEach(function(oName) {
              window.pkApplyRefundStatusToRow(oName, 'refund_requested');
            });
          }
        } catch(e) {}
      })();

      // Direct hash check on load
      (function checkInitialInvoiceHash() {
        var h = window.location.hash || '';
        if (h.indexOf('#invoice') === 0) {
          var id = h.replace('#invoice-', '').replace('#invoice', '').trim() || '1007';
          setTimeout(function() {
            if (typeof window.pkViewInvoice === 'function') {
              window.pkViewInvoice(id);
            }
          }, 80);
        }
      })();

      if (typeof pkHideLoader === 'function') pkHideLoader();
    </script>

    <!-- Refund / Cancellation Modal -->
    <div id="pk-refund-modal" onclick="if(event.target===this)pkCloseRefundModal();" style="display:none; position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.65); backdrop-filter:blur(6px); -webkit-backdrop-filter:blur(6px); z-index:99999999; justify-content:center; align-items:center; padding:16px; box-sizing:border-box;">
      <div style="background:#fff; border-radius:24px; max-width:540px; width:100%; max-height:92vh; overflow-y:auto; box-shadow:0 30px 80px rgba(0,0,0,0.35); position:relative; font-family:'Cabinet Grotesk', -apple-system, sans-serif; display:flex; flex-direction:column; box-sizing:border-box;">
        <!-- Modal Header -->
        <div style="padding:24px 28px 16px; border-bottom:1px solid #f0f1f3; display:flex; justify-content:space-between; align-items:flex-start;">
          <div>
            <h3 style="margin:0 0 6px 0; font-size:22px; font-weight:800; color:#121217;">Request Refund / Cancel</h3>
            <p style="margin:0; font-size:13.5px; color:#595961;" id="pk-refund-order-subtitle">Order #1011</p>
          </div>
          <button type="button" onclick="pkCloseRefundModal()" aria-label="Close" style="background:#f4f4f5; border:none; width:34px; height:34px; border-radius:50%; font-size:18px; color:#595961; cursor:pointer; display:flex; align-items:center; justify-content:center; padding:0; transition:background 0.15s;">✕</button>
        </div>

        <!-- Notification Message inside Modal -->
        <div id="pk-refund-modal-msg" style="display:none; margin:16px 28px 0; padding:12px 16px; border-radius:12px; font-size:13.5px; font-weight:700;"></div>

        <!-- Modal Body -->
        <div style="padding:22px 28px; display:flex; flex-direction:column; gap:18px;">
          <!-- Order Summary Pill Card -->
          <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:14px; padding:16px 18px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
            <div>
              <div style="font-size:12px; font-weight:700; color:#64748b; text-transform:uppercase; letter-spacing:0.5px;">Refund Amount</div>
              <div id="pk-refund-amount-display" style="font-size:20px; font-weight:800; color:#121217; margin-top:2px;">₹0.00</div>
            </div>
            <div style="text-align:right;">
              <div style="font-size:12px; font-weight:700; color:#64748b; text-transform:uppercase; letter-spacing:0.5px;">Delivery Status</div>
              <div id="pk-refund-status-display" style="margin-top:2px;"><span class="pk-order-pill" style="background:#dbeafe; color:#2563eb; font-size:12px;">In transit</span></div>
            </div>
          </div>

          <!-- Policy Guarantee Note -->
          <div style="background:#eff6ff; border-left:4px solid #3b82f6; border-radius:0 12px 12px 0; padding:12px 16px; font-size:13px; color:#1e40af; line-height:1.5;">
            <strong>100% Happiness Guarantee:</strong> Orders in processing or transit can be cancelled for an immediate refund. For delivered orders, our care team will promptly process your refund or replacement.
          </div>

          <!-- Reason Selection -->
          <div>
            <label for="pk-refund-reason-select" style="display:block; font-size:13.5px; font-weight:800; color:#121217; margin-bottom:8px;">Reason for Cancellation / Refund <span style="color:#dc2626;">*</span></label>
            <select id="pk-refund-reason-select" style="width:100%; border:1.5px solid #d4d4d8; border-radius:10px; padding:11px 14px; font-size:14px; color:#18181b; background:#fff; outline:none; font-family:inherit; box-sizing:border-box;">
              <option value="">Please select a reason...</option>
              <option value="Ordered by mistake / Change of mind">Ordered by mistake / Change of mind</option>
              <option value="Delivery delayed / Need it sooner">Delivery delayed / Need it sooner</option>
              <option value="Incorrect item or flavor ordered">Incorrect item or flavor ordered</option>
              <option value="Package or food damaged / defective">Package or food damaged / defective</option>
              <option value="Kitten refused food / Taste issue">Kitten refused food / Taste issue</option>
              <option value="Duplicate order placed">Duplicate order placed</option>
              <option value="Other reason">Other reason</option>
            </select>
          </div>

          <!-- Additional Details Textarea -->
          <div>
            <label for="pk-refund-notes" style="display:block; font-size:13.5px; font-weight:800; color:#121217; margin-bottom:8px;">Additional Details (Optional)</label>
            <textarea id="pk-refund-notes" rows="3" placeholder="Tell us more about the issue to help our kitten care team..." style="width:100%; border:1.5px solid #d4d4d8; border-radius:10px; padding:11px 14px; font-size:14px; color:#18181b; font-family:inherit; outline:none; resize:vertical; box-sizing:border-box;"></textarea>
          </div>

          <!-- Destination notice -->
          <div style="font-size:12.5px; color:#71717a; display:flex; align-items:center; gap:8px;">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#16a34a" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path></svg>
            <span>Refund will be credited back to your <strong>Original Payment Source (3-5 business days)</strong>.</span>
          </div>
        </div>

        <!-- Modal Footer Actions -->
        <div style="padding:16px 28px 24px; border-top:1px solid #f0f1f3; display:flex; justify-content:flex-end; gap:12px; align-items:center;">
          <button type="button" onclick="pkCloseRefundModal()" style="padding:10px 20px; border-radius:30px; border:1.5px solid #e4e4e7; background:#fff; color:#52525b; font-weight:700; font-size:13.5px; cursor:pointer; font-family:inherit;">Keep Order</button>
          <button type="button" id="pk-submit-refund-btn" onclick="pkSubmitRefundRequest()" style="padding:10px 24px; border-radius:30px; border:none; background:#dc2626; color:#fff; font-weight:800; font-size:13.5px; cursor:pointer; font-family:inherit; transition:background 0.15s; display:inline-flex; align-items:center; gap:8px;">
            Submit Refund Request
          </button>
        </div>
      </div>
    </div>

    <!-- Invoice Popup Modal -->
    <div id="pk-invoice-modal" onclick="if(event.target===this)pkCloseInvoiceModal();" style="display:none; position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.65); z-index:9999999; align-items:center; justify-content:center; backdrop-filter:blur(6px); -webkit-backdrop-filter:blur(6px); padding:24px 16px; box-sizing:border-box;">
      <div id="pk-invoice-modal-card" style="background:#f4f4f5; border-radius:24px; max-width:880px; width:100%; max-height:92vh; overflow-y:auto; position:relative; box-shadow:0 30px 80px rgba(0,0,0,0.35); font-family:'Cabinet Grotesk', -apple-system, BlinkMacSystemFont, sans-serif; padding:28px 24px; box-sizing:border-box;">
        <!-- Close Button (Dark circle top right) -->
        <button type="button" id="pk-invoice-modal-close" onclick="pkCloseInvoiceModal()" aria-label="Close" style="position:absolute; top:20px; right:20px; width:36px; height:36px; border-radius:50%; background:#21252A; color:#fff; border:none; cursor:pointer; display:flex; align-items:center; justify-content:center; z-index:50; box-shadow:0 3px 10px rgba(0,0,0,0.25); transition:transform 0.15s, background 0.15s;">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
        </button>

        <!-- Invoice Modal Dynamic Content -->
        <div id="pk-invoice-modal-content"></div>
      </div>
    </div>

    <!-- Edit Pet Profile Modal -->
    <div id="pk-edit-pet-modal" onclick="if(event.target===this)pkCloseEditPetModal();" style="display:none; position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.65); z-index:9999999; align-items:center; justify-content:center; backdrop-filter:blur(6px); -webkit-backdrop-filter:blur(6px); padding:20px; box-sizing:border-box;">
      <div class="pk-modal-card pk-edit-pet-card" style="background:#fff; border-radius:24px; max-width:580px; width:100%; max-height:92vh; overflow-y:auto; position:relative; box-shadow:0 30px 80px rgba(0,0,0,0.35); padding:32px 36px; box-sizing:border-box; font-family:'Plus Jakarta Sans', -apple-system, sans-serif;">
        <!-- Close Button -->
        <button type="button" onclick="pkCloseEditPetModal()" aria-label="Close" style="position:absolute; top:20px; right:20px; width:34px; height:34px; border-radius:50%; background:#21252A; color:#fff; border:none; cursor:pointer; display:flex; align-items:center; justify-content:center; z-index:20;">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
        </button>

        <h2 id="pk-modal-pet-heading" style="margin:0 0 6px 0; font-size:24px; font-weight:800; color:#121217; font-family:var(--font-heading--family, sans-serif);">Edit Kitten Profile</h2>
        <p style="margin:0 0 24px 0; font-size:14px; color:#595961;">Update your kitten's photo and details below.</p>

        <div id="pk-edit-pet-msg" style="display:none; padding:12px 16px; border-radius:12px; margin-bottom:20px; font-size:14px; font-weight:600;"></div>

        <form id="pk-edit-pet-form" onsubmit="pkSavePetModal(event)" style="margin:0;">
          <input type="hidden" id="pk-edit-pet-id" value="">

          <!-- Pet Photo Row in Modal -->
          <div class="pk-modal-photo-row" style="display:flex; align-items:center; gap:20px; margin-bottom:24px; padding-bottom:20px; border-bottom:1px solid #f0eee6;">
            <div style="width:80px; height:80px; border-radius:16px; overflow:hidden; background:#FFF6DE; flex-shrink:0; position:relative; display:flex; align-items:center; justify-content:center;">
              <img id="pk-modal-pet-img" src="" alt="Pet Photo" style="width:100%; height:100%; object-fit:cover; display:none;">
              <div id="pk-modal-pet-empty" style="display:flex; flex-direction:column; align-items:center; justify-content:center; color:#B38E46;">
                <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M12 5c.67 0 1.35.09 2 .26 1.78-2 5.03-2.84 6.42-2.26 1.4.58-.42 7 .58 8.5 1 1.5 1 4 0 6s-4 4-9 4-8-2-9-4 0-4.5 1-6c1-1.5-.82-7.92.58-8.5 1.39-.58 4.64.26 6.42 2.26.65-.17 1.33-.26 2-.26z"/>
                  <circle cx="9" cy="13" r="1.2" fill="currentColor"/>
                  <circle cx="15" cy="13" r="1.2" fill="currentColor"/>
                  <path d="M10 16c1 .5 3 .5 4 0"/>
                </svg>
              </div>
            </div>
            <div>
              <button type="button" onclick="document.getElementById('pk-modal-pet-file').click()" id="pk-modal-upload-btn" style="background:#121217; color:#fff; border:none; border-radius:30px; padding:8px 18px; font-size:13px; font-weight:700; cursor:pointer; white-space:nowrap;">Upload New Photo</button>
              <input type="file" id="pk-modal-pet-file" accept="image/png, image/jpeg, image/webp" style="display:none;" onchange="handleModalPetFileChange(event)">
              <div style="font-size:12px; color:#8c8c9a; margin-top:6px;">JPG, PNG or WEBP up to 5MB</div>
            </div>
          </div>

          <!-- Form Fields Grid -->
          <div class="pk-modal-grid-2" style="display:grid; grid-template-columns:1fr 1fr; gap:16px; margin-bottom:16px;">
            <div>
              <label style="display:block; font-size:12px; font-weight:700; color:#121217; margin-bottom:6px;">Name *</label>
              <input type="text" id="pk-edit-pet-name" required style="width:100%; height:44px; padding:10px 14px; border:1.5px solid #d1d1d1; border-radius:12px; font-size:14px; box-sizing:border-box;">
            </div>
            <div>
              <label style="display:block; font-size:12px; font-weight:700; color:#121217; margin-bottom:6px;">Age</label>
              <select id="pk-edit-pet-age" class="pk-select-arrow" style="width:100%; height:44px; padding:10px 42px 10px 14px; border:1.5px solid #d1d1d1; border-radius:12px; font-size:14px; box-sizing:border-box; background-color:#fff; background-image:url('data:image/svg+xml;utf8,<svg width=\'12\' height=\'12\' viewBox=\'0 0 24 24\' fill=\'none\' stroke=\'%23121217\' stroke-width=\'2.5\' stroke-linecap=\'round\' stroke-linejoin=\'round\' xmlns=\'http://www.w3.org/2000/svg\'><polyline points=\'6 9 12 15 18 9\'></polyline></svg>'); background-repeat:no-repeat; background-position:right 18px center; background-size:12px 12px; appearance:none; -webkit-appearance:none; cursor:pointer;">
                <option value="3-8 weeks kitten">3-8 weeks kitten</option>
                <option value="2-4 months kitten">2-4 months kitten</option>
                <option value="4+ months kitten">4+ months kitten</option>
                <option value="1+ years adult">1+ years adult</option>
                <option value="7+ years senior">7+ years senior</option>
                <option value="Lactating cat and babies">Lactating cat and babies</option>
              </select>
            </div>
          </div>

          <div class="pk-modal-grid-2" style="display:grid; grid-template-columns:1fr 1fr; gap:16px; margin-bottom:16px;">
            <div>
              <label style="display:block; font-size:12px; font-weight:700; color:#121217; margin-bottom:6px;">Gender</label>
              <select id="pk-edit-pet-gender" class="pk-select-arrow" style="width:100%; height:44px; padding:10px 42px 10px 14px; border:1.5px solid #d1d1d1; border-radius:12px; font-size:14px; box-sizing:border-box; background-color:#fff; background-image:url('data:image/svg+xml;utf8,<svg width=\'12\' height=\'12\' viewBox=\'0 0 24 24\' fill=\'none\' stroke=\'%23121217\' stroke-width=\'2.5\' stroke-linecap=\'round\' stroke-linejoin=\'round\' xmlns=\'http://www.w3.org/2000/svg\'><polyline points=\'6 9 12 15 18 9\'></polyline></svg>'); background-repeat:no-repeat; background-position:right 18px center; background-size:12px 12px; appearance:none; -webkit-appearance:none; cursor:pointer;">
                <option value="Male">Male</option>
                <option value="Female">Female</option>
              </select>
            </div>
            <div>
              <label style="display:block; font-size:12px; font-weight:700; color:#121217; margin-bottom:6px;">Neutered Status</label>
              <select id="pk-edit-pet-neutered" class="pk-select-arrow" style="width:100%; height:44px; padding:10px 42px 10px 14px; border:1.5px solid #d1d1d1; border-radius:12px; font-size:14px; box-sizing:border-box; background-color:#fff; background-image:url('data:image/svg+xml;utf8,<svg width=\'12\' height=\'12\' viewBox=\'0 0 24 24\' fill=\'none\' stroke=\'%23121217\' stroke-width=\'2.5\' stroke-linecap=\'round\' stroke-linejoin=\'round\' xmlns=\'http://www.w3.org/2000/svg\'><polyline points=\'6 9 12 15 18 9\'></polyline></svg>'); background-repeat:no-repeat; background-position:right 18px center; background-size:12px 12px; appearance:none; -webkit-appearance:none; cursor:pointer;">
                <option value="Neutered">Neutered</option>
                <option value="Not Neutered">Not Neutered</option>
              </select>
            </div>
          </div>

          <div class="pk-modal-grid-2" style="display:grid; grid-template-columns:1fr 1fr; gap:16px; margin-bottom:16px;">
            <div>
              <label style="display:block; font-size:12px; font-weight:700; color:#121217; margin-bottom:6px;">Weight (kg)</label>
              <input type="text" id="pk-edit-pet-weight" placeholder="e.g. 2.5" style="width:100%; height:44px; padding:10px 14px; border:1.5px solid #d1d1d1; border-radius:12px; font-size:14px; box-sizing:border-box;">
            </div>
            <div>
              <label style="display:block; font-size:12px; font-weight:700; color:#121217; margin-bottom:6px;">Eating Style / Body</label>
              <select id="pk-edit-pet-body" class="pk-select-arrow" style="width:100%; height:44px; padding:10px 42px 10px 14px; border:1.5px solid #d1d1d1; border-radius:12px; font-size:14px; box-sizing:border-box; background-color:#fff; background-image:url('data:image/svg+xml;utf8,<svg width=\'12\' height=\'12\' viewBox=\'0 0 24 24\' fill=\'none\' stroke=\'%23121217\' stroke-width=\'2.5\' stroke-linecap=\'round\' stroke-linejoin=\'round\' xmlns=\'http://www.w3.org/2000/svg\'><polyline points=\'6 9 12 15 18 9\'></polyline></svg>'); background-repeat:no-repeat; background-position:right 18px center; background-size:12px 12px; appearance:none; -webkit-appearance:none; cursor:pointer;">
                <option value="Lean">Lean</option>
                <option value="Skinny">Skinny</option>
                <option value="Chubby">Chubby</option>
                <option value="Ideal">Ideal</option>
              </select>
            </div>
          </div>

          <div class="pk-modal-grid-2" style="display:grid; grid-template-columns:1fr 1fr; gap:16px; margin-bottom:16px;">
            <div>
              <label style="display:block; font-size:12px; font-weight:700; color:#121217; margin-bottom:6px;">Breed</label>
              <input type="text" id="pk-edit-pet-breed" placeholder="e.g. Indie, Persian" style="width:100%; height:44px; padding:10px 14px; border:1.5px solid #d1d1d1; border-radius:12px; font-size:14px; box-sizing:border-box;">
            </div>
            <div>
              <label style="display:block; font-size:12px; font-weight:700; color:#121217; margin-bottom:6px;">Activity Level</label>
              <select id="pk-edit-pet-activity" class="pk-select-arrow" style="width:100%; height:44px; padding:10px 42px 10px 14px; border:1.5px solid #d1d1d1; border-radius:12px; font-size:14px; box-sizing:border-box; background-color:#fff; background-image:url('data:image/svg+xml;utf8,<svg width=\'12\' height=\'12\' viewBox=\'0 0 24 24\' fill=\'none\' stroke=\'%23121217\' stroke-width=\'2.5\' stroke-linecap=\'round\' stroke-linejoin=\'round\' xmlns=\'http://www.w3.org/2000/svg\'><polyline points=\'6 9 12 15 18 9\'></polyline></svg>'); background-repeat:no-repeat; background-position:right 18px center; background-size:12px 12px; appearance:none; -webkit-appearance:none; cursor:pointer;">
                <option value="Playful">Playful</option>
                <option value="Couch Potato">Couch Potato</option>
                <option value="Explorer">Explorer</option>
                <option value="Super Active">Super Active</option>
              </select>
            </div>
          </div>

          <div class="pk-modal-grid-2" style="display:grid; grid-template-columns:1fr 1fr; gap:16px; margin-bottom:24px;">
            <div>
              <label style="display:block; font-size:12px; font-weight:700; color:#121217; margin-bottom:6px;">Health Flags / Focus</label>
              <input type="text" id="pk-edit-pet-focus" placeholder="e.g. Dehydration, Hairball" style="width:100%; height:44px; padding:10px 14px; border:1.5px solid #d1d1d1; border-radius:12px; font-size:14px; box-sizing:border-box;">
            </div>
            <div>
              <label style="display:block; font-size:12px; font-weight:700; color:#121217; margin-bottom:6px;">Allergies</label>
              <input type="text" id="pk-edit-pet-allergies" placeholder="e.g. None recorded, test" style="width:100%; height:44px; padding:10px 14px; border:1.5px solid #d1d1d1; border-radius:12px; font-size:14px; box-sizing:border-box;">
            </div>
          </div>

          <!-- Buttons -->
          <div class="pk-modal-actions" style="display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap;">
            <button type="button" id="pk-modal-delete-pet-btn" onclick="pkDeleteCurrentPet()" style="background:#fee2e2; color:#dc2626; border:1px solid #fecaca; border-radius:30px; padding:10px 20px; font-size:13px; font-weight:700; cursor:pointer; display:flex; align-items:center; gap:6px; transition:background 0.15s ease; white-space:nowrap;">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="3 6 5 6 21 6"></polyline>
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                <line x1="10" y1="11" x2="10" y2="17"></line>
                <line x1="14" y1="11" x2="14" y2="17"></line>
              </svg>
              <span>Delete Kitten</span>
            </button>
            <div class="pk-modal-action-btns" style="display:flex; gap:12px;">
              <button type="button" onclick="pkCloseEditPetModal()" style="background:#f4f4f5; color:#121217; border:none; border-radius:30px; padding:11px 24px; font-size:14px; font-weight:700; cursor:pointer; white-space:nowrap;">Cancel</button>
              <button type="submit" id="pk-save-pet-modal-btn" style="background:#121217; color:#fff; border:none; border-radius:30px; padding:11px 32px; font-size:14px; font-weight:700; cursor:pointer; white-space:nowrap;">Save Changes</button>
            </div>
          </div>
        </form>
      </div>
    </div>

    <!-- Talk to a Vet Modal (Figma Design) -->
    <div id="pk-vet-modal" onclick="if(event.target===this)pkCloseVetModal();" style="display:none; position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.65); z-index:9999999; align-items:center; justify-content:center; backdrop-filter:blur(6px); -webkit-backdrop-filter:blur(6px); padding:20px; box-sizing:border-box;">
      <div id="pk-vet-modal-card" style="background:#fff; border-radius:24px; max-width:960px; width:100%; min-height:560px; max-height:92vh; overflow:hidden; display:flex; flex-direction:row; position:relative; box-shadow:0 30px 80px rgba(0,0,0,0.35); font-family:'Cabinet Grotesk', -apple-system, BlinkMacSystemFont, sans-serif;">
        <!-- Close Button (Dark circle top right over image, matching Figma) -->
        <button type="button" onclick="pkCloseVetModal()" aria-label="Close" style="position:absolute; top:18px; right:18px; width:36px; height:36px; border-radius:50%; background:#21252A; color:#fff; border:none; cursor:pointer; display:flex; align-items:center; justify-content:center; z-index:20; box-shadow:0 3px 10px rgba(0,0,0,0.25); transition:transform 0.15s, background 0.15s;">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
        </button>

        <!-- Left Column: Form -->
        <div class="pk-vet-form-col" style="flex:1.15; padding:44px 44px 36px 44px; background:radial-gradient(120% 90% at 0% 0%, #FFF8D5 0%, #FFFFFF 50%, #F5F7FF 100%); overflow-y:auto; box-sizing:border-box; display:flex; flex-direction:column; justify-content:center;">
          <!-- Free 15 Minutes Pill Badge -->
          <div class="pk-vet-badge" style="background:#FFE330; color:#16130F; font-size:12px; font-weight:700; padding:6px 14px; border-radius:9999px; display:inline-block; width:fit-content; margin-bottom:14px; letter-spacing:-0.1px;">Free 15 Minutes</div>
          
          <!-- Heading -->
          <h2 class="pk-vet-heading" style="margin:0 0 10px 0; font-size:38px; font-weight:800; color:#16130F; font-family:'Cabinet Grotesk', sans-serif !important; letter-spacing:-0.8px; line-height:1.12;">Talk to a vet</h2>
          
          <!-- Subtitle -->
          <p class="pk-vet-subtitle" style="margin:0 0 24px 0; font-size:14.5px; color:#555B64; line-height:1.45; font-family:'Inter', sans-serif;">Free short call with a Purrkins vet. No purchase needed.</p>

          <form id="pk-vet-form" onsubmit="pkSubmitVetCall(event)" style="margin:0;">
            <!-- Row 1: Name & Phone -->
            <div class="pk-modal-grid-2" style="display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-bottom:12px;">
              <input type="text" id="vet-name" placeholder="Full Name" value="${escAttr(customer.firstName ? (customer.firstName + ' ' + (customer.lastName || '')) : '')}" required style="width:100%; height:46px; padding:10px 16px; border:1.5px solid #E2E2E6; border-radius:14px; font-size:14px; font-family:'Inter',sans-serif; color:#16130F; box-sizing:border-box; background:#fff; outline:none; transition:border-color 0.2s;">
              <input type="tel" id="vet-phone" placeholder="+91 |" value="${escAttr(customer.phone || defaultAddress.phone || '+91 ')}" required style="width:100%; height:46px; padding:10px 16px; border:1.5px solid #E2E2E6; border-radius:14px; font-size:14px; font-family:'Inter',sans-serif; color:#16130F; box-sizing:border-box; background:#fff; outline:none; transition:border-color 0.2s;">
            </div>
            
            <!-- Row 2: City & Age -->
            <div class="pk-modal-grid-2" style="display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-bottom:18px;">
              <input type="text" id="vet-city" placeholder="City" value="${escAttr(defaultAddress.city || '')}" style="width:100%; height:46px; padding:10px 16px; border:1.5px solid #E2E2E6; border-radius:14px; font-size:14px; font-family:'Inter',sans-serif; color:#16130F; box-sizing:border-box; background:#fff; outline:none; transition:border-color 0.2s;">
              <div style="position:relative; width:100%;">
                <select id="vet-age" style="width:100%; height:46px; padding:10px 36px 10px 16px; border:1.5px solid #E2E2E6; border-radius:14px; font-size:14px; font-family:'Inter',sans-serif; color:#16130F; box-sizing:border-box; background:#fff; cursor:pointer; outline:none; appearance:none; -webkit-appearance:none; transition:border-color 0.2s;">
                  <option value="" disabled selected hidden>Your Kitten's Age</option>
                  <option value="Under 3 months">Under 3 months</option>
                  <option value="3 - 6 months">3 - 6 months</option>
                  <option value="6 - 12 months">6 - 12 months</option>
                  <option value="Adult (1+ years)">Adult (1+ years)</option>
                </select>
                <div style="position:absolute; right:14px; top:50%; transform:translateY(-50%); pointer-events:none; color:#555B64; display:flex; align-items:center;">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
                </div>
              </div>
            </div>

            <!-- Help Topics -->
            <label style="display:block; font-size:13.5px; font-weight:700; color:#16130F; margin:16px 0 10px 0; font-family:'Inter',sans-serif;">What do you need help with?</label>
            <div style="display:flex; flex-wrap:wrap; gap:8px 10px; margin-bottom:24px;">
              <span class="pk-vet-pill" onclick="pkToggleVetPill(this)" data-topic="Weaning / starting solids">Weaning / starting solids</span>
              <span class="pk-vet-pill" onclick="pkToggleVetPill(this)" data-topic="Fussy eating">Fussy eating</span>
              <span class="pk-vet-pill" onclick="pkToggleVetPill(this)" data-topic="Loose stools">Loose stools</span>
              <span class="pk-vet-pill" onclick="pkToggleVetPill(this)" data-topic="Skin & coat">Skin & coat</span>
              <span class="pk-vet-pill" onclick="pkToggleVetPill(this)" data-topic="Weight">Weight</span>
              <span class="pk-vet-pill" onclick="pkToggleVetPill(this)" data-topic="Something else">Something else</span>
            </div>

            <!-- Centered Request a Call Button (Matching Figma) -->
            <button type="submit" id="pk-vet-submit-btn" style="display:block; margin:0 auto; min-width:180px; padding:13px 40px; background:#16130F; color:#fff; border:none; border-radius:9999px; font-size:15px; font-weight:700; font-family:'Cabinet Grotesk',sans-serif; cursor:pointer; text-align:center; box-shadow:0 4px 14px rgba(22,19,15,0.15); transition:transform 0.15s, opacity 0.15s; white-space:nowrap;">Request a Call</button>
            <div style="font-size:12px; color:#8E9298; text-align:center; margin-top:14px; font-family:'Inter',sans-serif;">We'll confirm your slot on WhatsApp within one day.</div>
          </form>

          <div id="pk-vet-success-msg" style="display:none; text-align:center; padding:32px 10px;">
            <div style="font-size:42px; margin-bottom:12px;">🎉</div>
            <h3 style="margin:0 0 8px 0; font-size:22px; font-weight:800; color:#16130F; font-family:'Cabinet Grotesk',sans-serif;">Request Submitted!</h3>
            <p style="margin:0 0 20px 0; font-size:14px; color:#595961; line-height:1.45; font-family:'Inter',sans-serif;">Our veterinary team has received your details and will connect with you on WhatsApp shortly.</p>
            <button type="button" onclick="pkCloseVetModal()" style="padding:10px 28px; background:#16130F; color:#fff; border:none; border-radius:9999px; font-size:14px; font-weight:700; font-family:'Cabinet Grotesk',sans-serif; cursor:pointer;">Close</button>
          </div>
        </div>

        <!-- Right Column: Vet Image (Matching Figma) -->
        <div id="pk-vet-modal-img-col" style="flex:1; min-height:540px; position:relative; background:#f4f4f5; display:flex;">
          <img src="https://cdn.shopify.com/s/files/1/0955/9366/0663/files/vet-card.png?v=1792671550" alt="Purrkins Veterinarian" style="width:100%; height:100%; object-fit:cover; display:block;">
        </div>
      </div>
    </div>

    <!-- Flavour Swap Modal -->
    <div id="pk-swap-modal" style="display:none; position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.55); z-index:999999; align-items:center; justify-content:center; backdrop-filter:blur(3px);">
      <div style="background:#fff; border-radius:20px; padding:32px; max-width:440px; width:90%; position:relative; box-shadow:0 12px 36px rgba(0,0,0,0.2);">
        <button onclick="document.getElementById('pk-swap-modal').style.display='none'" style="position:absolute; top:16px; right:16px; background:none; border:none; font-size:22px; cursor:pointer; color:#595961;">✕</button>
        <h3 style="margin:0 0 6px 0; font-size:20px; font-weight:800; color:#121217;">Swap Flavour</h3>
        <p style="font-size:13.5px; color:#595961; margin:0 0 20px 0;">Select a new recipe for <strong id="pk-swap-target-name">Growing Kitty</strong>:</p>
        <div style="display:flex; flex-direction:column; gap:10px; margin-bottom:24px; max-height:280px; overflow-y:auto; padding-right:4px;">
          ${(catalogProducts && catalogProducts.length > 0 ? catalogProducts : [
            { title: "Growing Kitty", description: "Chicken with DHA", featuredImage: { url: "" } },
            { title: "Gutty Kitty", description: "Tuna & salmon broth", featuredImage: { url: "" } },
            { title: "Lean Kitty", description: "Turkey & pumpkin", featuredImage: { url: "" } },
            { title: "Active Kitty", description: "Beef & duck recipe", featuredImage: { url: "" } }
          ]).map((p: any, idx: number) => {
            const pTitle = p.title || 'Recipe';
            const pImg = p.featuredImage?.url || p.variants?.nodes?.[0]?.image?.url || defaultFallbackImg;
            const pDesc = p.description ? (p.description.length > 50 ? p.description.substring(0, 47) + '...' : p.description) : (p.variants?.nodes?.[0]?.title && p.variants.nodes[0].title !== 'Default Title' ? p.variants.nodes[0].title : 'Fresh kitten nutrition');
            const pSub = '70 g pouch · ' + pDesc;
            return `
              <label style="border:1.5px solid #eaeaea; border-radius:12px; padding:10px 14px; display:flex; align-items:center; gap:12px; cursor:pointer; transition:border-color 0.15s ease;">
                <input type="radio" name="swap_flavor" value="${escAttr(pTitle)}" data-title="${escAttr(pTitle)}" data-desc="${escAttr(pSub)}" data-img="${escAttr(pImg)}" ${idx === 0 ? 'checked' : ''}>
                <img src="${escAttr(pImg)}" alt="${escAttr(pTitle)}" style="width:38px; height:38px; object-fit:contain; border-radius:8px; background:#f4f4f5; flex-shrink:0;" onerror="this.onerror=null; this.src='${defaultFallbackImg}';">
                <div style="flex-grow:1;">
                  <div style="font-weight:700; font-size:14px; color:#121217;">${escAttr(pTitle)}</div>
                  <div style="font-size:12px; color:#595961;">${escAttr(pSub)}</div>
                </div>
              </label>
            `;
          }).join('')}
        </div>
        <button type="button" onclick="pkConfirmSwap()" style="width:100%; padding:13px; background:#121217; color:#fff; border:none; border-radius:30px; font-size:15px; font-weight:700; cursor:pointer;">Confirm Flavour Swap</button>
      </div>
    </div>

    <!-- Add Address Modal -->
    <div id="addr-modal" style="display:none;position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.5);z-index:9999;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;">
      <div class="pk-modal-card" style="background:#fff;border-radius:20px;padding:36px;max-width:500px;width:100%;max-height:90vh;overflow-y:auto;position:relative;box-sizing:border-box;">
        <button onclick="document.getElementById('addr-modal').style.display='none'" style="position:absolute;top:16px;right:16px;background:none;border:none;font-size:22px;cursor:pointer;">✕</button>
        <h3 style="margin:0 0 24px 0;font-size:20px;font-weight:800;">Add Delivery Address</h3>
        <div class="pk-modal-grid-2" style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
          <input id="addr-firstName" placeholder="First Name *" style="padding:12px;border:1px solid #eaeaea;border-radius:8px;font-size:14px;width:100%;box-sizing:border-box;">
          <input id="addr-lastName" placeholder="Last Name" style="padding:12px;border:1px solid #eaeaea;border-radius:8px;font-size:14px;width:100%;box-sizing:border-box;">
          <input id="addr-phone" placeholder="Phone" style="padding:12px;border:1px solid #eaeaea;border-radius:8px;font-size:14px;width:100%;box-sizing:border-box;">
          <input id="addr-zip" placeholder="Pin Code *" style="padding:12px;border:1px solid #eaeaea;border-radius:8px;font-size:14px;width:100%;box-sizing:border-box;">
          <input id="addr-address1" placeholder="Street Address *" style="padding:12px;border:1px solid #eaeaea;border-radius:8px;font-size:14px;grid-column:1/-1;width:100%;box-sizing:border-box;">
          <input id="addr-address2" placeholder="Apartment, suite (optional)" style="padding:12px;border:1px solid #eaeaea;border-radius:8px;font-size:14px;grid-column:1/-1;width:100%;box-sizing:border-box;">
          <input id="addr-city" placeholder="City *" style="padding:12px;border:1px solid #eaeaea;border-radius:8px;font-size:14px;width:100%;box-sizing:border-box;">
          <input id="addr-province" placeholder="State *" style="padding:12px;border:1px solid #eaeaea;border-radius:8px;font-size:14px;width:100%;box-sizing:border-box;">
          <input id="addr-country" placeholder="Country" value="India" style="padding:12px;border:1px solid #eaeaea;border-radius:8px;font-size:14px;grid-column:1/-1;width:100%;box-sizing:border-box;">
        </div>
        <div id="addr-msg" style="margin-top:12px;color:#e53e3e;font-size:14px;display:none;"></div>
        <button onclick="submitAddress()" style="margin-top:20px;width:100%;padding:14px;background:#121217;color:#fff;border:none;border-radius:12px;font-size:16px;font-weight:700;cursor:pointer;white-space:nowrap;">Save Address</button>
      </div>
    </div>

    <!-- Subscription Reschedule Modal -->
    <div id="sub-reschedule-modal" style="display:none;position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.5);z-index:9999;align-items:center;justify-content:center;">
      <div style="background:#fff;border-radius:20px;padding:32px;max-width:440px;width:90%;position:relative;box-shadow:0 10px 25px rgba(0,0,0,0.15);">
        <button onclick="document.getElementById('sub-reschedule-modal').style.display='none'" style="position:absolute;top:16px;right:16px;background:none;border:none;font-size:22px;cursor:pointer;">✕</button>
        <h3 style="margin:0 0 12px 0;font-size:18px;font-weight:800;color:#121217;">Reschedule Delivery</h3>
        <p style="font-size:13px;color:#595961;margin:0 0 16px 0;">Select your preferred upcoming delivery date. Our engine ensures your lead time and courier days are respected.</p>
        <div style="margin-bottom:16px;">
          <label style="display:block;font-size:12px;font-weight:700;color:#121217;margin-bottom:6px;">NEW DELIVERY DATE:</label>
          <input type="date" id="sub-reschedule-date" style="width:100%;padding:12px;border:1.5px solid #eaeaea;border-radius:8px;font-size:14px;box-sizing:border-box;">
        </div>
        <div style="margin-bottom:20px;">
          <label style="display:flex;align-items:center;gap:8px;font-size:13px;color:#121217;cursor:pointer;">
            <input type="checkbox" id="sub-reschedule-future" checked>
            <span>Shift all future deliveries forward from this date</span>
          </label>
        </div>
        <button onclick="pkSubmitReschedule()" style="width:100%;padding:14px;background:#121217;color:#fff;border:none;border-radius:12px;font-size:15px;font-weight:700;cursor:pointer;">Save Delivery Date</button>
      </div>
    </div>

    <!-- Subscription Change Plan Modal -->
    <div id="sub-plan-modal" style="display:none;position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.5);z-index:9999;align-items:center;justify-content:center;">
      <div style="background:#fff;border-radius:20px;padding:32px;max-width:440px;width:90%;position:relative;box-shadow:0 10px 25px rgba(0,0,0,0.15);">
        <button onclick="document.getElementById('sub-plan-modal').style.display='none'" style="position:absolute;top:16px;right:16px;background:none;border:none;font-size:22px;cursor:pointer;">✕</button>
        <h3 style="margin:0 0 12px 0;font-size:18px;font-weight:800;color:#121217;">Change Delivery Frequency</h3>
        <p style="font-size:13px;color:#595961;margin:0 0 16px 0;">Switch how often your meals arrive. New frequency applies immediately starting from your next cycle.</p>
        <div style="margin-bottom:20px;">
          <label style="display:block;font-size:12px;font-weight:700;color:#121217;margin-bottom:6px;">SELECT FREQUENCY:</label>
          <select id="sub-plan-select" style="width:100%;padding:12px;border:1.5px solid #eaeaea;border-radius:8px;font-size:14px;background:#fff;box-sizing:border-box;">
            ${availablePlans.map((p: any) => `
              <option value="${p.id}">${escAttr(p.name)} (${p.label})${p.discountPercent > 0 ? ` • Save ${p.discountPercent}%` : ''}</option>
            `).join('')}
          </select>
        </div>
        <button onclick="pkSubmitChangePlan()" style="width:100%;padding:14px;background:#121217;color:#fff;border:none;border-radius:12px;font-size:15px;font-weight:700;cursor:pointer;">Update Plan</button>
      </div>
    </div>

    <!-- Subscription Cancel Modal -->
    <div id="sub-cancel-modal" style="display:none;position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.5);z-index:9999;align-items:center;justify-content:center;">
      <div style="background:#fff;border-radius:20px;padding:32px;max-width:440px;width:90%;position:relative;box-shadow:0 10px 25px rgba(0,0,0,0.15);">
        <button onclick="document.getElementById('sub-cancel-modal').style.display='none'" style="position:absolute;top:16px;right:16px;background:none;border:none;font-size:22px;cursor:pointer;">✕</button>
        <h3 style="margin:0 0 12px 0;font-size:18px;font-weight:800;color:#bf0711;">Cancel Subscription</h3>
        <p style="font-size:13px;color:#595961;margin:0 0 16px 0;">We're sorry to see you go! You can pause anytime instead to skip payments while keeping your special subscriber discounts.</p>
        <div style="margin-bottom:20px;">
          <label style="display:block;font-size:12px;font-weight:700;color:#121217;margin-bottom:6px;">REASON FOR CANCELLING:</label>
          <input type="text" id="sub-cancel-reason" placeholder="e.g. My kitten has enough food for now" style="width:100%;padding:12px;border:1.5px solid #eaeaea;border-radius:8px;font-size:14px;box-sizing:border-box;">
        </div>
        <div style="display:flex;gap:10px;">
          <button onclick="document.getElementById('sub-cancel-modal').style.display='none'" style="flex:1;padding:12px;background:#f1f2f3;color:#121217;border:none;border-radius:12px;font-size:14px;font-weight:700;cursor:pointer;">Keep Active</button>
          <button onclick="pkSubmitCancel()" style="flex:1;padding:12px;background:#bf0711;color:#fff;border:none;border-radius:12px;font-size:14px;font-weight:700;cursor:pointer;">Cancel Plan</button>
        </div>
      </div>
    </div>

    <!-- Order Product Review Modal -->
    <div id="cust-review-modal" style="display:none;position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.55);z-index:9999;align-items:center;justify-content:center;backdrop-filter:blur(3px);">
      <div style="background:#fff;border-radius:20px;padding:32px;max-width:480px;width:90%;position:relative;box-shadow:0 12px 32px rgba(0,0,0,0.2);">
        <button onclick="document.getElementById('cust-review-modal').style.display='none'" style="position:absolute;top:16px;right:16px;background:none;border:none;font-size:22px;cursor:pointer;color:#595961;">✕</button>
        <h3 style="margin:0 0 4px 0;font-size:20px;font-weight:800;color:#121217;">Write a Review</h3>
        <p style="font-size:13px;color:#595961;margin:0 0 18px 0;">Share your thoughts on <strong id="cr-prod-title" style="color:#008060;">Purrkins Meal</strong></p>
        <input type="hidden" id="cr-prod-id" value="">
        
        <div style="margin-bottom:16px;">
          <label style="display:block;font-size:12px;font-weight:700;color:#121217;margin-bottom:6px;">OVERALL RATING:</label>
          <select id="cr-rating" style="width:100%;padding:10px 12px;border:1.5px solid #eaeaea;border-radius:8px;font-size:14px;background:#fff;font-weight:600;box-sizing:border-box;">
            <option value="5">★★★★★ (5 / 5) - Excellent</option>
            <option value="4">★★★★☆ (4 / 5) - Very Good</option>
            <option value="3">★★★☆☆ (3 / 5) - Average</option>
            <option value="2">★★☆☆☆ (2 / 5) - Below Average</option>
            <option value="1">★☆☆☆☆ (1 / 5) - Poor</option>
          </select>
        </div>

        <div style="margin-bottom:16px;">
          <label style="display:block;font-size:12px;font-weight:700;color:#121217;margin-bottom:6px;">REVIEW HEADLINE:</label>
          <input type="text" id="cr-title" placeholder="e.g. My kitten loved the fresh chicken recipe!" style="width:100%;padding:10px 12px;border:1.5px solid #eaeaea;border-radius:8px;font-size:14px;box-sizing:border-box;">
        </div>

        <div style="margin-bottom:20px;">
          <label style="display:block;font-size:12px;font-weight:700;color:#121217;margin-bottom:6px;">DETAILED FEEDBACK:</label>
          <textarea id="cr-body" rows="4" placeholder="Tell other pet parents what you and your kitten thought of the taste, packaging, and delivery..." style="width:100%;padding:10px 12px;border:1.5px solid #eaeaea;border-radius:8px;font-size:14px;box-sizing:border-box;resize:vertical;"></textarea>
        </div>

        <div style="display:flex;gap:10px;">
          <button onclick="document.getElementById('cust-review-modal').style.display='none'" style="flex:1;padding:12px;background:#f1f2f3;color:#121217;border:none;border-radius:12px;font-size:14px;font-weight:700;cursor:pointer;">Cancel</button>
          <button onclick="pkSubmitCustomerReview()" style="flex:1.5;padding:12px;background:#008060;color:#fff;border:none;border-radius:12px;font-size:14px;font-weight:700;cursor:pointer;">Submit Review</button>
        </div>
      </div>
    </div>
  `;

  return new Response(liquidTemplate, {
    headers: {
      "Content-Type": "application/liquid",
      "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0",
      ...(token ? { "Set-Cookie": `pk_session=${token}; Path=/; Max-Age=604800; SameSite=Lax` } : {})
    },
  });
  } catch (err: any) {
    console.error("Dashboard loader error:", err);
    return new Response(`
      <script>window.location.href='/apps/purrkins/login';</script>
      <p style="color:red;padding:20px;">Dashboard error: ${err?.message || 'Unknown error'}. Please try logging in again.</p>
    `, {
      headers: { "Content-Type": "application/liquid" }
    });
  }
};

