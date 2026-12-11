import { useEffect, useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData, useNavigation } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { authenticate } from "../shopify.server";
import { fetchEmailSubscribers } from "../utils/subscribers.server";

interface DiscountSummary {
  id: string;
  title: string;
  kind: "CODE" | "AUTOMATIC";
  code: string | null;
  status: string;
  summary: string;
  startsAt: string | null;
  usageCount: number | null;
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  const shop = session.shop;

  const emailSubscribers = await fetchEmailSubscribers(admin);

  let discounts: DiscountSummary[] = [];
  let missingDiscountScope = false;
  let loadError: string | null = null;

  try {
    const res = await admin.graphql(
      `#graphql
      query ListStoreDiscounts {
        discountNodes(first: 50, sortKey: CREATED_AT, reverse: true) {
          nodes {
            id
            discount {
              __typename
              ... on DiscountCodeBasic {
                title
                status
                summary
                startsAt
                asyncUsageCount
                codes(first: 1) { nodes { code } }
              }
              ... on DiscountAutomaticBasic {
                title
                status
                summary
                startsAt
                asyncUsageCount
              }
              ... on DiscountCodeFreeShipping {
                title
                status
                summary
                startsAt
                asyncUsageCount
                codes(first: 1) { nodes { code } }
              }
              ... on DiscountAutomaticFreeShipping {
                title
                status
                summary
                startsAt
                asyncUsageCount
              }
            }
          }
        }
      }`,
    );
    const json: any = await res.json();
    if (json.errors?.length) {
      const msg = json.errors.map((e: any) => e.message).join("; ");
      if (/access denied|read_discounts|write_discounts/i.test(msg)) {
        missingDiscountScope = true;
      }
      loadError = msg;
    } else {
      const nodes = json.data?.discountNodes?.nodes ?? [];
      discounts = nodes
        .filter((n: any) => n?.discount?.title)
        .map((n: any) => {
          const d = n.discount;
          const isCode = String(d.__typename || "").includes("Code");
          return {
            id: n.id,
            title: d.title,
            kind: isCode ? "CODE" : "AUTOMATIC",
            code: isCode ? (d.codes?.nodes?.[0]?.code ?? null) : null,
            status: d.status || "ACTIVE",
            summary: d.summary || "",
            startsAt: d.startsAt || null,
            usageCount: typeof d.asyncUsageCount === "number" ? d.asyncUsageCount : null,
          };
        });
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/access denied|read_discounts|write_discounts|403/i.test(msg)) {
      missingDiscountScope = true;
    }
    loadError = msg;
  }

  return { shop, discounts, emailSubscribers, missingDiscountScope, loadError };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = String(formData.get("intent") || "");

  try {
    if (intent === "create_discount") {
      const discountMode = String(formData.get("discountMode") || "CODE") as "CODE" | "AUTOMATIC";
      const title = String(formData.get("title") || "").trim();
      const code = String(formData.get("code") || "").trim().toUpperCase().replace(/\s+/g, "");
      const valueType = String(formData.get("valueType") || "PERCENTAGE") as "PERCENTAGE" | "FIXED_AMOUNT";
      const rawValue = parseFloat(String(formData.get("value") || "15"));
      const appliesOncePerCustomer = formData.get("appliesOncePerCustomer") === "true";
      const minSubtotalRaw = parseFloat(String(formData.get("minSubtotal") || "0"));
      const customerTarget = String(formData.get("customerTarget") || "ALL") as "ALL" | "SUBSCRIBED";

      if (!title) return { success: false, message: "Please enter a discount title." };
      if (discountMode === "CODE" && !code) {
        return { success: false, message: "Please enter a discount code (e.g. SUBSCRIBE15 or PURRKINS20)." };
      }
      if (isNaN(rawValue) || rawValue <= 0) {
        return { success: false, message: "Please enter a valid discount value greater than 0." };
      }
      if (valueType === "PERCENTAGE" && rawValue > 100) {
        return { success: false, message: "Percentage discount cannot exceed 100%." };
      }

      const customerGetsValue =
        valueType === "PERCENTAGE"
          ? { percentage: Math.round(rawValue * 100) / 10000 }
          : { discountAmount: { amount: rawValue.toFixed(2), appliesOnEachItem: false } };

      // Check if shop has at least one SellingPlanGroup before passing subscription-only fields
      let shopHasSubscriptions = false;
      try {
        const spRes = await admin.graphql(`#graphql query CheckSubs { sellingPlanGroups(first: 1) { nodes { id } } }`);
        const spJson: any = await spRes.json();
        shopHasSubscriptions = (spJson.data?.sellingPlanGroups?.nodes?.length ?? 0) > 0;
      } catch {
        shopHasSubscriptions = false;
      }

      const customerGets: Record<string, unknown> = {
        value: customerGetsValue,
        items: { all: true },
        ...(shopHasSubscriptions
          ? { appliesOnOneTimePurchase: true, appliesOnSubscription: true }
          : {}),
      };

      const minimumRequirement =
        !isNaN(minSubtotalRaw) && minSubtotalRaw > 0
          ? { subtotal: { greaterThanOrEqualToSubtotal: minSubtotalRaw.toFixed(2) } }
          : undefined;

      const combinesWith = {
        orderDiscounts: true,
        productDiscounts: true,
        shippingDiscounts: true,
      };

      if (discountMode === "AUTOMATIC") {
        const res = await admin.graphql(
          `#graphql
          mutation CreateAutoDiscount($input: DiscountAutomaticBasicInput!) {
            discountAutomaticBasicCreate(automaticBasicDiscount: $input) {
              automaticDiscountNode { id }
              userErrors { field message }
            }
          }`,
          {
            variables: {
              input: {
                title,
                startsAt: new Date().toISOString(),
                customerGets,
                ...(minimumRequirement ? { minimumRequirement } : {}),
                combinesWith,
              },
            },
          },
        );
        const json: any = await res.json();
        if (json.errors?.length) throw new Error(json.errors.map((e: any) => e.message).join("; "));
        const ue = json.data?.discountAutomaticBasicCreate?.userErrors ?? [];
        if (ue.length > 0) throw new Error(ue.map((e: any) => e.message).join("; "));
        return { success: true, message: `Automatic discount "${title}" created in Shopify!` };
      }

      // Code discount: optionally target Email Subscribers via Shopify Customer Segment or individual subscribed customer IDs
      let customerSelection: Record<string, unknown> = { all: true };
      if (customerTarget === "SUBSCRIBED") {
        const subSummary = await fetchEmailSubscribers(admin);
        const subIds = subSummary.customers.filter((c) => c.isSubscribed).map((c) => c.id);
        if (subIds.length > 0) {
          customerSelection = { customers: { add: subIds } };
        }
      }

      const res = await admin.graphql(
        `#graphql
        mutation CreateCodeDiscount($input: DiscountCodeBasicInput!) {
          discountCodeBasicCreate(basicCodeDiscount: $input) {
            codeDiscountNode { id }
            userErrors { field message }
          }
        }`,
        {
          variables: {
            input: {
              title,
              code,
              startsAt: new Date().toISOString(),
              customerSelection,
              customerGets,
              appliesOncePerCustomer,
              ...(minimumRequirement ? { minimumRequirement } : {}),
              combinesWith,
            },
          },
        },
      );
      const json: any = await res.json();
      if (json.errors?.length) throw new Error(json.errors.map((e: any) => e.message).join("; "));
      const ue = json.data?.discountCodeBasicCreate?.userErrors ?? [];
      if (ue.length > 0) throw new Error(ue.map((e: any) => e.message).join("; "));
      return { success: true, message: `Discount code "${code}" created in Shopify!` };
    }

    if (intent === "delete_discount") {
      const id = String(formData.get("id") || "");
      const kind = String(formData.get("kind") || "CODE");
      if (!id) return { success: false, message: "Missing discount ID." };

      if (kind === "AUTOMATIC") {
        const res = await admin.graphql(
          `#graphql
          mutation DeleteAutoDiscount($id: ID!) {
            discountAutomaticDelete(id: $id) {
              deletedAutomaticDiscountId
              userErrors { field message }
            }
          }`,
          { variables: { id } },
        );
        const json: any = await res.json();
        if (json.errors?.length) throw new Error(json.errors.map((e: any) => e.message).join("; "));
        const ue = json.data?.discountAutomaticDelete?.userErrors ?? [];
        if (ue.length > 0) throw new Error(ue.map((e: any) => e.message).join("; "));
      } else {
        const res = await admin.graphql(
          `#graphql
          mutation DeleteCodeDiscount($id: ID!) {
            discountCodeDelete(id: $id) {
              deletedCodeDiscountId
              userErrors { field message }
            }
          }`,
          { variables: { id } },
        );
        const json: any = await res.json();
        if (json.errors?.length) throw new Error(json.errors.map((e: any) => e.message).join("; "));
        const ue = json.data?.discountCodeDelete?.userErrors ?? [];
        if (ue.length > 0) throw new Error(ue.map((e: any) => e.message).join("; "));
      }
      return { success: true, message: "Discount deleted from Shopify." };
    }

    return { success: false, message: "Unknown action" };
  } catch (err: unknown) {
    return { success: false, message: err instanceof Error ? err.message : String(err) };
  }
};

export default function DiscountsPage() {
  const { shop, discounts, emailSubscribers, missingDiscountScope, loadError } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const shopify = useAppBridge();
  const nav = useNavigation();
  const isBusy = nav.state !== "idle";

  const [discountMode, setDiscountMode] = useState<"CODE" | "AUTOMATIC">("CODE");
  const [title, setTitle] = useState("Subscribe & Save 15% Off");
  const [code, setCode] = useState("SUBSCRIBE15");
  const [valueType, setValueType] = useState<"PERCENTAGE" | "FIXED_AMOUNT">("PERCENTAGE");
  const [value, setValue] = useState("15");
  const [minSubtotal, setMinSubtotal] = useState("");
  const [appliesOncePerCustomer, setAppliesOncePerCustomer] = useState(false);
  const [customerTarget, setCustomerTarget] = useState<"ALL" | "SUBSCRIBED">("ALL");

  useEffect(() => {
    if (actionData?.message) {
      shopify.toast.show(actionData.message, { isError: !actionData.success });
    }
  }, [actionData, shopify]);

  const applyPreset = (preset: "sub15" | "welcome20" | "auto15") => {
    if (preset === "sub15") {
      setDiscountMode("CODE");
      setTitle("Subscribe & Save 15% Off");
      setCode("SUBSCRIBE15");
      setValueType("PERCENTAGE");
      setValue("15");
      setMinSubtotal("");
      setAppliesOncePerCustomer(false);
      setCustomerTarget("ALL");
    } else if (preset === "welcome20") {
      setDiscountMode("CODE");
      setTitle("Subscriber First Purchase 20% Off");
      setCode("PURRKINS20");
      setValueType("PERCENTAGE");
      setValue("20");
      setMinSubtotal("");
      setAppliesOncePerCustomer(true);
      setCustomerTarget("SUBSCRIBED");
    } else {
      setDiscountMode("AUTOMATIC");
      setTitle("Automatic 15% Off Store Offer");
      setCode("");
      setValueType("PERCENTAGE");
      setValue("15");
      setMinSubtotal("");
      setAppliesOncePerCustomer(false);
      setCustomerTarget("ALL");
    }
  };

  const shopSlug = shop.replace(".myshopify.com", "");

  return (
    <s-page heading="Discount Offers & Subscriber Promotions">
      <div slot="primary-action">
        <a
          href={`https://admin.shopify.com/store/${shopSlug}/discounts`}
          target="_top"
          style={{
            background: "#0F172A",
            color: "#FFFFFF",
            borderRadius: "8px",
            padding: "9px 16px",
            fontSize: "13px",
            fontWeight: "700",
            textDecoration: "none",
            display: "inline-block",
          }}
        >
          Open Shopify Discounts ↗
        </a>
      </div>

      <s-stack direction="block" gap="base">
        {missingDiscountScope && (
          <div
            style={{
              background: "#FFFBEB",
              border: "1px solid #FDE68A",
              borderRadius: "12px",
              padding: "18px 20px",
              color: "#92400E",
            }}
          >
            <strong style={{ display: "block", fontSize: "14px", marginBottom: "6px" }}>
              ⚠️ App needs `read_discounts` &amp; `write_discounts` permission to create discounts directly here
            </strong>
            <div style={{ fontSize: "13px", lineHeight: "1.5" }}>
              Add <code>read_discounts,write_discounts</code> to your app scopes in Shopify Dev Dashboard (and approve the update in Shopify Admin), or create the discount right away in{" "}
              <a
                href={`https://admin.shopify.com/store/${shopSlug}/discounts/new`}
                target="_top"
                style={{ color: "#92400E", fontWeight: "700", textDecoration: "underline" }}
              >
                Shopify Admin → Discounts
              </a>
              .
            </div>
          </div>
        )}

        {loadError && !missingDiscountScope && (
          <div style={{ background: "#FEF2F2", border: "1px solid #FECACA", borderRadius: "12px", padding: "14px 18px", color: "#991B1B", fontSize: "13px" }}>
            {loadError}
          </div>
        )}

        {/* Create Discount Offer Card */}
        <div style={cardStyle}>
          <div style={{ marginBottom: "16px" }}>
            <h2 style={{ fontSize: "17px", fontWeight: "800", margin: "0 0 4px 0", color: "#0F172A" }}>
              Create New Discount Offer
            </h2>
            <p style={{ fontSize: "13px", color: "#64748B", margin: 0 }}>
              Create discount codes or automatic checkout discounts for your {emailSubscribers.subscribedCount} email subscriber(s) or all shoppers.
            </p>
          </div>

          {/* Quick Presets */}
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginBottom: "18px" }}>
            <button type="button" onClick={() => applyPreset("welcome20")} style={presetBtnStyle}>
              ⚡ 20% Off First Purchase (PURRKINS20)
            </button>
            <button type="button" onClick={() => applyPreset("sub15")} style={presetBtnStyle}>
              ⚡ 15% Off Subscribe Code (SUBSCRIBE15)
            </button>
            <button type="button" onClick={() => applyPreset("auto15")} style={presetBtnStyle}>
              ⚡ Automatic 15% Off at Checkout
            </button>
          </div>

          <Form method="post">
            <input type="hidden" name="intent" value="create_discount" />

            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "14px", marginBottom: "14px" }}>
              <div>
                <label htmlFor="disc-mode" style={labelStyle}>Offer Type</label>
                <select
                  id="disc-mode"
                  name="discountMode"
                  value={discountMode}
                  onChange={(e) => setDiscountMode(e.target.value as "CODE" | "AUTOMATIC")}
                  style={inputStyle}
                >
                  <option value="CODE">Discount Code (Customer enters or link auto-applies)</option>
                  <option value="AUTOMATIC">Automatic Discount (Applied automatically in Checkout)</option>
                </select>
              </div>

              <div>
                <label htmlFor="disc-title" style={labelStyle}>Offer Title</label>
                <input
                  id="disc-title"
                  type="text"
                  name="title"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g. Subscriber 20% Off"
                  style={inputStyle}
                  required
                />
              </div>

              {discountMode === "CODE" && (
                <div>
                  <label htmlFor="disc-code" style={labelStyle}>Discount Code</label>
                  <input
                    id="disc-code"
                    type="text"
                    name="code"
                    value={code}
                    onChange={(e) => setCode(e.target.value.toUpperCase())}
                    placeholder="e.g. PURRKINS20"
                    style={{ ...inputStyle, fontFamily: "monospace", fontWeight: "700" }}
                    required
                  />
                </div>
              )}
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "14px", marginBottom: "16px" }}>
              <div>
                <label htmlFor="disc-value-type" style={labelStyle}>Discount Type</label>
                <select
                  id="disc-value-type"
                  name="valueType"
                  value={valueType}
                  onChange={(e) => setValueType(e.target.value as "PERCENTAGE" | "FIXED_AMOUNT")}
                  style={inputStyle}
                >
                  <option value="PERCENTAGE">Percentage (%)</option>
                  <option value="FIXED_AMOUNT">Fixed Amount (₹)</option>
                </select>
              </div>

              <div>
                <label htmlFor="disc-value" style={labelStyle}>
                  {valueType === "PERCENTAGE" ? "Discount %" : "Discount Amount (₹)"}
                </label>
                <input
                  id="disc-value"
                  type="number"
                  name="value"
                  min="1"
                  max={valueType === "PERCENTAGE" ? "100" : "100000"}
                  step="0.5"
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                  style={inputStyle}
                  required
                />
              </div>

              <div>
                <label htmlFor="disc-min" style={labelStyle}>Min. Order Amount (₹, optional)</label>
                <input
                  id="disc-min"
                  type="number"
                  name="minSubtotal"
                  min="0"
                  value={minSubtotal}
                  onChange={(e) => setMinSubtotal(e.target.value)}
                  placeholder="No minimum"
                  style={inputStyle}
                />
              </div>

              {discountMode === "CODE" && (
                <div>
                  <label htmlFor="disc-target" style={labelStyle}>Eligible Customers</label>
                  <select
                    id="disc-target"
                    name="customerTarget"
                    value={customerTarget}
                    onChange={(e) => setCustomerTarget(e.target.value as "ALL" | "SUBSCRIBED")}
                    style={inputStyle}
                  >
                    <option value="ALL">All Customers</option>
                    <option value="SUBSCRIBED">
                      Subscribed Customers Only ({emailSubscribers.subscribedCount})
                    </option>
                  </select>
                </div>
              )}
            </div>

            {discountMode === "CODE" && (
              <label style={{ display: "inline-flex", alignItems: "center", gap: "8px", fontSize: "13px", fontWeight: "600", color: "#334155", marginBottom: "16px", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  name="appliesOncePerCustomer"
                  value="true"
                  checked={appliesOncePerCustomer}
                  onChange={(e) => setAppliesOncePerCustomer(e.target.checked)}
                />
                Limit to 1 use per customer (First purchase offer)
              </label>
            )}

            <div>
              <button
                type="submit"
                disabled={isBusy || missingDiscountScope}
                style={{
                  background: missingDiscountScope ? "#94A3B8" : "#0F172A",
                  color: "#FFFFFF",
                  border: "none",
                  borderRadius: "8px",
                  padding: "10px 22px",
                  fontSize: "13px",
                  fontWeight: "700",
                  cursor: missingDiscountScope ? "not-allowed" : "pointer",
                }}
              >
                {isBusy ? "Creating..." : "Create Discount Offer in Shopify"}
              </button>
            </div>
          </Form>
        </div>

        {/* Active Discounts Table */}
        <div style={cardStyle}>
          <h2 style={{ fontSize: "17px", fontWeight: "800", margin: "0 0 14px 0", color: "#0F172A" }}>
            Active Shopify Discount Offers ({discounts.length})
          </h2>

          {discounts.length === 0 ? (
            <div style={{ textAlign: "center", padding: "28px 16px", color: "#64748B", background: "#F8FAFC", borderRadius: "8px", fontSize: "13px" }}>
              No discount offers found yet. Use the form above to create your first offer.
            </div>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px" }}>
                <thead>
                  <tr style={{ background: "#F8FAFC", borderBottom: "1px solid #E2E8F0", textAlign: "left", color: "#64748B", fontSize: "11px", textTransform: "uppercase" }}>
                    <th style={{ padding: "12px 14px" }}>Offer</th>
                    <th style={{ padding: "12px 14px" }}>Type / Code</th>
                    <th style={{ padding: "12px 14px" }}>Summary</th>
                    <th style={{ padding: "12px 14px" }}>Status</th>
                    <th style={{ padding: "12px 14px" }}>Uses</th>
                    <th style={{ padding: "12px 14px", textAlign: "right" }}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {discounts.map((d) => (
                    <tr key={d.id} style={{ borderBottom: "1px solid #F1F5F9" }}>
                      <td style={{ padding: "14px", fontWeight: "700", color: "#0F172A" }}>{d.title}</td>
                      <td style={{ padding: "14px" }}>
                        {d.code ? (
                          <span style={{ background: "#F1F5F9", border: "1px solid #CBD5E1", padding: "3px 8px", borderRadius: "6px", fontFamily: "monospace", fontWeight: "700", color: "#0F172A" }}>
                            {d.code}
                          </span>
                        ) : (
                          <span style={{ background: "#EEF2FF", color: "#3730A3", padding: "3px 8px", borderRadius: "6px", fontSize: "11px", fontWeight: "700" }}>
                            AUTOMATIC
                          </span>
                        )}
                      </td>
                      <td style={{ padding: "14px", color: "#475569" }}>{d.summary}</td>
                      <td style={{ padding: "14px" }}>
                        <span
                          style={{
                            padding: "3px 10px",
                            borderRadius: "999px",
                            fontSize: "11px",
                            fontWeight: "700",
                            background: d.status === "ACTIVE" ? "#ECFDF5" : "#F1F5F9",
                            color: d.status === "ACTIVE" ? "#065F46" : "#64748B",
                          }}
                        >
                          {d.status}
                        </span>
                      </td>
                      <td style={{ padding: "14px", color: "#0F172A", fontWeight: "600" }}>{d.usageCount ?? 0}</td>
                      <td style={{ padding: "14px", textAlign: "right" }}>
                        <Form method="post" style={{ display: "inline" }}>
                          <input type="hidden" name="intent" value="delete_discount" />
                          <input type="hidden" name="id" value={d.id} />
                          <input type="hidden" name="kind" value={d.kind} />
                          <button
                            type="submit"
                            disabled={isBusy}
                            style={{
                              background: "#FEF2F2",
                              color: "#DC2626",
                              border: "1px solid #FECACA",
                              borderRadius: "6px",
                              padding: "5px 10px",
                              fontSize: "12px",
                              fontWeight: "600",
                              cursor: "pointer",
                            }}
                          >
                            Delete
                          </button>
                        </Form>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </s-stack>
    </s-page>
  );
}

const cardStyle: React.CSSProperties = {
  background: "#fff",
  borderRadius: "14px",
  border: "1px solid #E2E8F0",
  padding: "22px",
  boxShadow: "0 1px 3px rgba(0,0,0,0.05)",
};

const labelStyle: React.CSSProperties = {
  display: "block",
  fontSize: "12px",
  fontWeight: "700",
  color: "#334155",
  marginBottom: "6px",
};

const inputStyle: React.CSSProperties = {
  width: "100%",
  padding: "9px 12px",
  borderRadius: "8px",
  border: "1px solid #CBD5E1",
  fontSize: "13px",
  color: "#0F172A",
  background: "#FFFFFF",
  boxSizing: "border-box",
};

const presetBtnStyle: React.CSSProperties = {
  background: "#F8FAFC",
  color: "#0F172A",
  border: "1px solid #CBD5E1",
  borderRadius: "999px",
  padding: "6px 14px",
  fontSize: "12px",
  fontWeight: "700",
  cursor: "pointer",
};
