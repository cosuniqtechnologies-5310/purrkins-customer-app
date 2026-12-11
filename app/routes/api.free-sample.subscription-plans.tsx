import type { LoaderFunctionArgs } from "react-router";
import prisma from "../db.server";
import { syncSellingPlans } from "../utils/subscription.server";
import { isRealShopifyGid } from "../utils/subscription-shopify.server";

const lastAutoSyncByShop = new Map<string, number>();

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);
  const shop = url.searchParams.get("shop") || "purrkins-new-iejue1b0.myshopify.com";
  const forceSync = url.searchParams.get("sync") === "1";

  try {
    let plans = await prisma.subscriptionPlan.findMany({
      where: { shop, active: true },
      orderBy: { position: "asc" },
    });

    const needsRealSync =
      forceSync ||
      (plans.length > 0 && plans.some((p) => !isRealShopifyGid(p.sellingPlanId, "SellingPlan")));

    let syncError: string | null = null;
    if (needsRealSync) {
      const now = Date.now();
      const lastAttempt = lastAutoSyncByShop.get(shop) || 0;
      if (forceSync || now - lastAttempt > 60_000) {
        lastAutoSyncByShop.set(shop, now);
        try {
          await syncSellingPlans(shop);
          plans = await prisma.subscriptionPlan.findMany({
            where: { shop, active: true },
            orderBy: { position: "asc" },
          });
        } catch (err: unknown) {
          syncError = err instanceof Error ? err.message : String(err);
          console.error("[subscription-plans] Auto-sync with Shopify failed:", syncError);
        }
      }
    }

    const firstDiscount = plans.find((p) => p.discountPercent > 0)?.discountPercent ?? 15;

    return new Response(
      JSON.stringify({
        success: true,
        discountPercent: firstDiscount,
        ...(syncError ? { syncError } : {}),
        plans: plans.map((p) => {
          const match = p.sellingPlanId ? String(p.sellingPlanId).match(/^gid:\/\/shopify\/SellingPlan\/(\d+)$/) : null;
          return {
            id: p.id,
            sellingPlanId: match ? p.sellingPlanId : null,
            numericSellingPlanId: match ? Number(match[1]) : null,
            name: p.name,
            label: p.label,
            interval: p.interval,
            intervalCount: p.intervalCount,
            discountPercent: p.discountPercent,
          };
        }),
      }),
      {
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": needsRealSync ? "no-store" : "public, max-age=60",
        },
      }
    );
  } catch (err: any) {
    return new Response(
      JSON.stringify({
        success: false,
        error: err.message,
        discountPercent: 15,
        plans: [],
      }),
      {
        status: 500,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
        },
      }
    );
  }
};
