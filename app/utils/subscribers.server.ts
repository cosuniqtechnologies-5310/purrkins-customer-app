import type { AdminClient } from "./subscription-shopify.server";

export interface ShopCustomerSubscriber {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  marketingState: string;
  isSubscribed: boolean;
  consentUpdatedAt: string | null;
  ordersCount: number;
  amountSpent: number;
  currencyCode: string;
  createdAt: string;
  tags: string[];
}

export interface EmailSubscribersSummary {
  totalCustomers: number;
  subscribedCount: number;
  unsubscribedCount: number;
  customers: ShopCustomerSubscriber[];
  error: string | null;
}

export async function fetchEmailSubscribers(admin: AdminClient): Promise<EmailSubscribersSummary> {
  try {
    const res = await admin.graphql(
      `#graphql
      query FetchCustomerSubscribers {
        customers(first: 100, sortKey: UPDATED_AT, reverse: true) {
          nodes {
            id
            displayName
            firstName
            lastName
            email
            phone
            numberOfOrders
            amountSpent {
              amount
              currencyCode
            }
            emailMarketingConsent {
              marketingState
              consentUpdatedAt
            }
            createdAt
            tags
          }
        }
      }`,
    );
    const json: any = await res.json();
    if (json.errors?.length) {
      throw new Error(json.errors.map((e: any) => e.message).join("; "));
    }
    const nodes = json.data?.customers?.nodes ?? [];
    const customers: ShopCustomerSubscriber[] = nodes.map((c: any) => {
      const state = c.emailMarketingConsent?.marketingState || "NOT_SUBSCRIBED";
      const fullName =
        c.displayName ||
        [c.firstName, c.lastName].filter(Boolean).join(" ").trim() ||
        c.email ||
        "Customer";
      return {
        id: c.id,
        name: fullName,
        email: c.email ?? null,
        phone: c.phone ?? null,
        marketingState: state,
        isSubscribed: state === "SUBSCRIBED",
        consentUpdatedAt: c.emailMarketingConsent?.consentUpdatedAt ?? null,
        ordersCount: Number(c.numberOfOrders ?? 0),
        amountSpent: Number(c.amountSpent?.amount ?? 0),
        currencyCode: c.amountSpent?.currencyCode || "INR",
        createdAt: c.createdAt,
        tags: c.tags ?? [],
      };
    });

    const subscribedCount = customers.filter((c) => c.isSubscribed).length;
    return {
      totalCustomers: customers.length,
      subscribedCount,
      unsubscribedCount: customers.length - subscribedCount,
      customers,
      error: null,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn("[subscribers] Failed to fetch Shopify customer subscribers:", message);
    return {
      totalCustomers: 0,
      subscribedCount: 0,
      unsubscribedCount: 0,
      customers: [],
      error: message,
    };
  }
}

export async function subscribeCustomerEmail(admin: AdminClient, customerId: string): Promise<void> {
  const res = await admin.graphql(
    `#graphql
    mutation SubscribeCustomerEmail($input: CustomerEmailMarketingConsentUpdateInput!) {
      customerEmailMarketingConsentUpdate(input: $input) {
        customer {
          id
          emailMarketingConsent {
            marketingState
          }
        }
        userErrors {
          field
          message
        }
      }
    }`,
    {
      variables: {
        input: {
          customerId,
          emailMarketingConsent: {
            marketingState: "SUBSCRIBED",
            marketingOptInLevel: "CONFIRMED_OPT_IN",
            consentUpdatedAt: new Date().toISOString(),
          },
        },
      },
    },
  );
  const json: any = await res.json();
  if (json.errors?.length) {
    throw new Error(json.errors.map((e: any) => e.message).join("; "));
  }
  const userErrors = json.data?.customerEmailMarketingConsentUpdate?.userErrors ?? [];
  if (userErrors.length > 0) {
    throw new Error(userErrors.map((e: any) => e.message).join("; "));
  }
}
