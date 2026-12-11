import type { LoaderFunctionArgs, ActionFunctionArgs } from "react-router";
import { authenticate, unauthenticated } from "../shopify.server";
import prisma from "../db.server";
import nodemailer from "nodemailer";
import jwt from "jsonwebtoken";
import { getLoaderHtml } from "../loader-snippet";

// Reusable nodemailer transporter with connection pooling for rapid email delivery
let cachedTransporter: ReturnType<typeof nodemailer.createTransport> | null = null;

function getTransporter() {
  if (!cachedTransporter) {
    cachedTransporter = nodemailer.createTransport({
      service: "gmail",
      pool: true,
      maxConnections: 3,
      maxMessages: 100,
      auth: {
        user: process.env.GMAIL_USER,
        pass: process.env.GMAIL_APP_PASSWORD,
      },
    });
  }
  return cachedTransporter;
}

export const action = async ({ request }: ActionFunctionArgs) => {
  console.log("=== APP PROXY ACTION CALLED ===");
  const url = new URL(request.url);
  console.log("URL:", url.toString());
  
  let admin, session;
  try {
    const authResult = await authenticate.public.appProxy(request);
    admin = authResult.admin;
    session = authResult.session;
    console.log("App Proxy Auth result - session:", session?.id, "admin defined:", !!admin);
  } catch (error) {
    console.error("App Proxy Auth threw an error:", error);
    return new Response(JSON.stringify({ error: "Unauthorized - Signature invalid or error thrown" }), { status: 401 });
  }

  const formData = await request.formData();
  const intent = formData.get("intent");
  const email = (formData.get("email") as string).trim().toLowerCase();

  if (intent === "send_otp") {
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return new Response(JSON.stringify({ success: false, error: "Please enter a valid email address." }), {
        status: 400,
        headers: { "Content-Type": "application/json" }
      });
    }

    const code = Math.floor(100000 + Math.random() * 900000).toString();

    try {
      const transporter = getTransporter();

      const dbPromise = prisma.oTP.deleteMany({ where: { email } }).then(() =>
        prisma.oTP.create({
          data: {
            email,
            code,
            expiresAt: new Date(Date.now() + 15 * 60000), // 15 minutes
          },
        })
      );

      const mailPromise = transporter.sendMail({
        from: `"Purrkins" <${process.env.GMAIL_USER}>`,
        to: email,
        subject: `Your Purrkins Login Code - ${new Date().toLocaleTimeString()}`,
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
            <h2 style="color: #121217; text-align: center;">Purrkins Login</h2>
            <p style="font-size: 16px; color: #595961; text-align: center;">Use the following 6-digit code to log in to your account. This code expires in 15 minutes.</p>
            <div style="background-color: #f4f4f5; padding: 15px; border-radius: 8px; text-align: center; margin: 20px 0;">
              <span style="font-size: 32px; font-weight: bold; letter-spacing: 5px; color: #000;">${code}</span>
            </div>
            <p style="font-size: 14px; color: #8c8c9a; text-align: center;">If you didn't request this, you can safely ignore this email.</p>
          </div>
        `,
      });

      // Run database write and email sending concurrently for maximum speed
      await Promise.all([dbPromise, mailPromise]);
      console.log(`Email and OTP sent successfully to ${email}`);
    } catch (e) {
      console.error("Email send failed:", e);
      cachedTransporter = null; // Reset pool on failure so next request recreates a clean connection
      return new Response(JSON.stringify({ success: false, error: "Failed to send email. Check Gmail credentials." }), { status: 500 });
    }

    return new Response(JSON.stringify({ success: true, message: "OTP Sent" }), {
      headers: { "Content-Type": "application/json" }
    });
  }

  if (intent === "verify_otp") {
    const code = (formData.get("code") as string).trim();
    
    const validOtp = await prisma.oTP.findFirst({
      where: { email, code, expiresAt: { gt: new Date() } }
    });

    if (!validOtp) {
      return new Response(JSON.stringify({ success: false, error: "Invalid or expired code" }), { status: 400 });
    }

    let graphqlClient = admin;
    if (!graphqlClient) {
      console.log("Admin from appProxy is undefined. Trying unauthenticated.admin...");
      let shop = url.searchParams.get("shop");
      if (!shop) {
        const offlineSession = await prisma.session.findFirst({ where: { isOnline: false } });
        shop = offlineSession?.shop || "purrkins-new-iejue1b0.myshopify.com";
      }
      if (shop) {
        try {
          const { admin: unauthAdmin } = await unauthenticated.admin(shop);
          graphqlClient = unauthAdmin;
        } catch (e) {
          console.error("Failed to get unauthenticated admin for shop:", shop, e);
        }
      }
    }

    if (!graphqlClient) {
      return new Response(JSON.stringify({ success: false, error: "App not fully installed. Merchant needs to open the app in Shopify admin." }), { status: 500, headers: { "Content-Type": "application/json" } });
    }
    
    let searchData: any;
    try {
      const searchRes = await graphqlClient.graphql(`
        query {
          customers(first: 5, query: "email:${email}") {
            edges { node { id email firstName lastName emailMarketingConsent { marketingState } } }
          }
        }
      `);
      searchData = await searchRes.json();
    } catch (gqlErr: any) {
      console.error("=== LOGIN GRAPHQL ERROR ===", gqlErr);
      return new Response(JSON.stringify({ success: false, error: gqlErr?.message || "Failed to query Shopify customer" }), {
        status: 500,
        headers: { "Content-Type": "application/json" }
      });
    }

    if (searchData?.errors && searchData.errors.length > 0) {
      console.error("=== LOGIN GRAPHQL ERRORS ===", JSON.stringify(searchData.errors, null, 2));
      return new Response(JSON.stringify({ success: false, error: searchData.errors[0]?.message || "Shopify GraphQL error" }), {
        status: 500,
        headers: { "Content-Type": "application/json" }
      });
    }

    console.log("=== LOGIN SEARCH RESULT ===", JSON.stringify(searchData?.data?.customers?.edges, null, 2));
    const customerEdge = searchData?.data?.customers?.edges?.[0];

    const emailMarketingConsent = {
      marketingState: "SUBSCRIBED",
      marketingOptInLevel: "CONFIRMED_OPT_IN",
      consentUpdatedAt: new Date().toISOString(),
    };
    
    let customerId;
    let customerFirstName = "";
    let customerLastName = "";
    let currentMarketingState = "";

    if (customerEdge) {
      customerId = customerEdge.node.id;
      customerFirstName = customerEdge.node.firstName || "";
      customerLastName = customerEdge.node.lastName || "";
      currentMarketingState = customerEdge.node.emailMarketingConsent?.marketingState || "";
      console.log("Found existing customer:", customerId, customerFirstName, customerEdge.node.email, "marketingState:", currentMarketingState);
    } else {
      // Create customer with email subscription enabled
      const createRes = await graphqlClient.graphql(`
        mutation customerCreate($input: CustomerInput!) {
          customerCreate(input: $input) {
            customer { id email firstName lastName emailMarketingConsent { marketingState } }
            userErrors { field message }
          }
        }
      `, {
        variables: { input: { email, emailMarketingConsent } }
      });
      const createData = await createRes.json();
      console.log("Create customer result:", JSON.stringify(createData?.data?.customerCreate || createData?.errors, null, 2));
      if (createData?.errors?.length > 0) {
        return new Response(JSON.stringify({ success: false, error: createData.errors[0]?.message || "Failed to create customer" }), {
          status: 500,
          headers: { "Content-Type": "application/json" }
        });
      }
      customerId = createData?.data?.customerCreate?.customer?.id;
      customerFirstName = createData?.data?.customerCreate?.customer?.firstName || "";
      customerLastName = createData?.data?.customerCreate?.customer?.lastName || "";
      currentMarketingState = createData?.data?.customerCreate?.customer?.emailMarketingConsent?.marketingState || "";
      if (!customerId) {
        const userErr = createData?.data?.customerCreate?.userErrors?.[0]?.message || "Could not create customer account";
        return new Response(JSON.stringify({ success: false, error: userErr }), {
          status: 500,
          headers: { "Content-Type": "application/json" }
        });
      }
    }

    // Ensure customer is subscribed to email marketing on login (covers existing Not subscribed customers too)
    if (customerId && currentMarketingState !== "SUBSCRIBED") {
      try {
        const consentRes = await graphqlClient.graphql(`
          mutation customerEmailMarketingConsentUpdate($input: CustomerEmailMarketingConsentUpdateInput!) {
            customerEmailMarketingConsentUpdate(input: $input) {
              customer {
                id
                emailMarketingConsent { marketingState marketingOptInLevel }
              }
              userErrors { field message }
            }
          }
        `, {
          variables: {
            input: { customerId, emailMarketingConsent }
          }
        });
        const consentData = await consentRes.json();
        console.log("Login email marketing consent result:", JSON.stringify(consentData?.data?.customerEmailMarketingConsentUpdate || consentData?.errors, null, 2));
      } catch (consentErr) {
        console.warn("Could not update email marketing consent during login:", consentErr);
      }
    }

    console.log("Final customerId for JWT:", customerId);

    await prisma.oTP.delete({ where: { id: validOtp.id } });

    // Generate JWT token for session
    const token = jwt.sign({ customerId, email }, process.env.SHOPIFY_API_SECRET || "s3cr3t", { expiresIn: "7d" });
    const customerFullName = [customerFirstName, customerLastName].filter(Boolean).join(" ").trim();

    return new Response(JSON.stringify({ 
      success: true, 
      token, 
      redirect: "/apps/purrkins/dashboard",
      customer: {
        id: customerId,
        email,
        name: customerFullName,
        firstName: customerFirstName,
        lastName: customerLastName
      }
    }), {
      headers: {
        "Content-Type": "application/json",
        "Set-Cookie": `pk_session=${token}; Path=/apps/purrkins; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 60 * 60}`
      }
    });
  }

  return new Response(JSON.stringify({ error: "Invalid intent" }), { status: 400 });
};

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);
  const isPopup = url.searchParams.get("popup") === "true";
  const appOrigin = (process.env.SHOPIFY_APP_URL || "https://purrkinsnew.duckdns.org").replace(/\/$/, "");

  const liquidTemplate = `
    ${getLoaderHtml(false)}
    <script>
      var isPopup = ${isPopup};
      // If already logged in via JWT, redirect to dashboard
      (function() {
        var t = localStorage.getItem('pk_session');
        if (t) {
          // Verify token is not expired by checking exp claim
          try {
            var payload = JSON.parse(atob(t.split('.')[1]));
            if (payload.exp && payload.exp * 1000 > Date.now()) {
              if (isPopup) {
                return; // Parent window handles the redirect
              }
              if (typeof pkShowLoader === 'function') pkShowLoader();
              document.cookie = "pk_session=" + t + "; path=/; max-age=" + (7*24*60*60);
              window.location.replace('/apps/purrkins/dashboard?session=' + encodeURIComponent(t));
              return;
            } else {
              // Token expired, clear it
              localStorage.removeItem('pk_session');
            }
          } catch(e) {
            localStorage.removeItem('pk_session');
          }
        }
        // Also fix header account icon
        document.addEventListener('DOMContentLoaded', function() {
          setTimeout(function() {
            document.querySelectorAll('a[href*="/account/login"], a[href="/account"]').forEach(function(el) {
              el.href = '/apps/purrkins/login';
            });
          }, 500);
        });
      })();
    </script>

    <style>
      body, html {
        margin: 0;
        padding: 0;
        font-family: var(--font-body--family, 'Inter', sans-serif);
        background-color: ${isPopup ? 'transparent' : '#f4f4f5'};
      }
      .pk-login-container {
        display: flex;
        justify-content: center;
        align-items: center;
        min-height: ${isPopup ? '100vh' : 'calc(100vh - 120px)'};
        padding: ${isPopup ? '0' : '40px 20px'};
      }
      .pk-login-card {
        display: flex;
        background: linear-gradient(135deg, #FFFAE0 0%, #E8F0FF 100%);
        border-radius: ${isPopup ? '0' : '24px'};
        overflow: hidden;
        max-width: ${isPopup ? '100%' : '1000px'};
        width: 100%;
        box-shadow: ${isPopup ? 'none' : '0 10px 40px rgba(0,0,0,0.05)'};
        ${isPopup ? 'min-height: 100vh;' : ''}
      }
      .pk-login-left {
        flex: 1;
        padding: ${isPopup ? '40px' : '60px'};
        display: flex;
        flex-direction: column;
        justify-content: center;
      }
      .pk-login-right {
        flex: 1.2;
        background-image: url('${appOrigin}/api/free-sample/login-images.png');
        background-size: contain;
        background-position: center;
        background-repeat: no-repeat;
        min-height: 500px;
      }
      .pk-login-title {
        font-family: var(--font-heading--family, sans-serif);
        font-size: 36px;
        font-weight: 900;
        color: #121217;
        margin: 0 0 40px 0;
      }

      /* Email Step Styles */
      .pk-inline-input-group {
        position: relative;
        margin-bottom: 25px;
      }
      .pk-inline-input-group input {
        width: 100%;
        padding: 20px 60px 20px 20px;
        border-radius: 12px;
        border: 2px solid #0056b3;
        background: #fff;
        font-size: 16px;
        box-sizing: border-box;
        outline: none;
        transition: 0.2s;
        box-shadow: 0 2px 10px rgba(0,0,0,0.02);
      }
      .pk-inline-input-group input:focus {
        border-color: #004494;
        box-shadow: 0 0 0 3px rgba(0, 86, 179, 0.15);
      }
      .pk-inline-input-btn {
        position: absolute;
        right: 15px;
        top: 50%;
        transform: translateY(-50%);
        background: transparent;
        border: none;
        cursor: pointer;
        padding: 8px;
        display: flex;
        align-items: center;
        justify-content: center;
        color: #121217;
        transition: 0.2s;
      }
      .pk-inline-input-btn:hover {
        transform: translateY(-50%) translateX(3px);
      }
      .pk-inline-input-btn:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }
      .pk-btn-arrow-icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .pk-btn-loader {
        display: none;
        align-items: center;
        justify-content: center;
      }
      .pk-inline-input-btn.loading .pk-btn-arrow-icon {
        display: none;
      }
      .pk-inline-input-btn.loading .pk-btn-loader {
        display: inline-flex;
      }
      .pk-inline-input-btn.loading {
        cursor: wait !important;
        opacity: 1 !important;
      }
      .pk-inline-input-btn.loading:hover {
        transform: translateY(-50%) !important;
      }
      .pk-spinner {
        animation: pk-spin 0.75s linear infinite;
      }
      @keyframes pk-spin {
        from { transform: rotate(0deg); }
        to { transform: rotate(360deg); }
      }
      #otp-sending-status {
        display: none;
        align-items: center;
        gap: 8px;
        color: #121217;
        font-size: 13px;
        font-weight: 600;
        background: #f4f4f5;
        border: 1px solid #e4e4e7;
        padding: 6px 14px;
        border-radius: 20px;
        width: fit-content;
        margin-top: -12px;
        margin-bottom: 20px;
      }
      .pk-pulse-dot {
        display: inline-block;
        width: 7px;
        height: 7px;
        background-color: #121217;
        border-radius: 50%;
        animation: pk-pulse 1s ease-in-out infinite;
      }
      @keyframes pk-pulse {
        0%, 100% { opacity: 0.3; transform: scale(0.8); }
        50% { opacity: 1; transform: scale(1.3); }
      }
      .pk-checkbox-group {
        display: flex;
        align-items: center;
        gap: 12px;
        margin-bottom: 0;
      }
      .pk-checkbox-group input[type="checkbox"] {
        appearance: none;
        width: 20px;
        height: 20px;
        border: 1px solid #d1d1d1;
        border-radius: 4px;
        background: #fff;
        cursor: pointer;
        position: relative;
      }
      .pk-checkbox-group input[type="checkbox"]:checked {
        background: #121217;
        border-color: #121217;
      }
      .pk-checkbox-group input[type="checkbox"]:checked::after {
        content: '';
        position: absolute;
        top: 2px;
        left: 6px;
        width: 4px;
        height: 10px;
        border: solid white;
        border-width: 0 2px 2px 0;
        transform: rotate(45deg);
      }
      .pk-checkbox-group label {
        font-size: 15px;
        color: #121217;
        cursor: pointer;
      }

      /* OTP Step Styles */
      .pk-otp-title {
        font-size: 28px;
        font-weight: 700;
        color: #000;
        margin: 0 0 10px 0;
      }
      .pk-otp-subtitle {
        font-size: 15px;
        color: #595961;
        margin-bottom: 30px;
      }
      .pk-otp-change {
        color: #121217;
        font-weight: 700;
        text-decoration: underline;
        margin-left: 8px;
        cursor: pointer;
      }
      .pk-otp-change:hover {
        opacity: 0.7;
      }
      .pk-otp-inputs {
        display: flex;
        gap: 10px;
        margin-bottom: 20px;
      }
      .pk-otp-inputs input {
        width: 45px;
        height: 60px;
        border: 1px solid #d1d1d1;
        border-radius: 8px;
        font-size: 24px;
        text-align: center;
        background: #fff;
        outline: none;
        transition: 0.2s;
      }
      .pk-otp-inputs input:focus {
        border-color: #0056b3;
        border-width: 2px;
        box-shadow: 0 0 0 3px rgba(0, 86, 179, 0.1);
      }
      
      .errors {
        background: #fff0f0;
        color: #d8000c;
        padding: 15px;
        border-radius: 12px;
        margin-bottom: 20px;
        font-size: 14px;
        border: 1px solid #ffd2d2;
        display: none;
      }

      /* Google button removed */

      @media (max-width: 900px) {
        .pk-login-card {
          flex-direction: column;
        }
        .pk-login-right {
          min-height: 300px;
        }
        .pk-login-left {
          padding: 40px 20px;
        }
        .pk-otp-inputs input {
          width: 40px;
          height: 50px;
          font-size: 20px;
        }
      }
    </style>

    <div class="pk-login-container">
      <div class="pk-login-card">
        <div class="pk-login-left">
          
          <div id="otp-flow-container">
            <!-- Step 1: Email Form -->
            <form id="otp-email-form">
              <h1 class="pk-login-title">Log in or sign up</h1>
              
              <div class="errors" id="otp-error"></div>
              
              <div class="pk-inline-input-group">
                <input type="email" name="email" id="otp-email" placeholder="Email" required autocomplete="email">
                <button type="submit" class="pk-inline-input-btn" id="otp-send-btn" aria-label="Submit">
                  <span class="pk-btn-arrow-icon">
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"></line><polyline points="12 5 19 12 12 19"></polyline></svg>
                  </span>
                  <span class="pk-btn-loader">
                    <svg class="pk-spinner" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#121217" stroke-width="2.5" stroke-linecap="round">
                      <circle cx="12" cy="12" r="9" stroke="rgba(18, 18, 23, 0.15)" stroke-width="2.5" fill="none"></circle>
                      <path d="M12 3a9 9 0 0 1 9 9"></path>
                    </svg>
                  </span>
                </button>
              </div>

              <div id="otp-sending-status">
                <span class="pk-pulse-dot"></span>
                Sending verification code...
              </div>

              <div class="pk-checkbox-group">
                <input type="checkbox" id="news-offers" name="news" checked>
                <label for="news-offers">Email me with news and offers</label>
              </div>
            </form>

            <!-- Step 2: Verify OTP Form -->
            <form id="otp-verify-form" style="display: none;">
              <h2 class="pk-otp-title">Enter code</h2>
              <div class="pk-otp-subtitle">
                Sent to <span id="display-email"></span>
                <a class="pk-otp-change" id="otp-back-btn">Change</a>
              </div>

              <div class="errors" id="verify-error"></div>
              
              <div class="pk-otp-inputs" id="otp-inputs">
                <input type="text" maxlength="1" pattern="[0-9]*" inputmode="numeric" required autocomplete="off">
                <input type="text" maxlength="1" pattern="[0-9]*" inputmode="numeric" required autocomplete="off">
                <input type="text" maxlength="1" pattern="[0-9]*" inputmode="numeric" required autocomplete="off">
                <input type="text" maxlength="1" pattern="[0-9]*" inputmode="numeric" required autocomplete="off">
                <input type="text" maxlength="1" pattern="[0-9]*" inputmode="numeric" required autocomplete="off">
                <input type="text" maxlength="1" pattern="[0-9]*" inputmode="numeric" required autocomplete="off">
              </div>
              
              <div id="verifying-text" style="display: none; color: #121217; font-weight: 700; margin-top: 14px; font-size: 14px;">Verifying code...</div>
            </form>
          </div>
        </div>
        <div class="pk-login-right"></div>
      </div>
    </div>
    
    <script>
      (function() {
        var emailForm = document.getElementById('otp-email-form');
        var verifyForm = document.getElementById('otp-verify-form');
        var emailInput = document.getElementById('otp-email');
        var displayEmail = document.getElementById('display-email');
        var currentEmail = '';

        // Loader & State Helper
        function setSendingOtpLoading(isLoading) {
          var btn = document.getElementById('otp-send-btn');
          var input = document.getElementById('otp-email');
          var status = document.getElementById('otp-sending-status');
          if (btn) {
            btn.disabled = isLoading;
            if (isLoading) {
              btn.classList.add('loading');
            } else {
              btn.classList.remove('loading');
            }
          }
          if (input) {
            input.disabled = isLoading;
          }
          if (status) {
            status.style.display = isLoading ? 'flex' : 'none';
          }
        }

        // Step 1: Handle Email Submission
        if(emailForm) {
          emailForm.addEventListener('submit', function(e) {
            e.preventDefault();
            setSendingOtpLoading(true);
            document.getElementById('otp-error').style.display = 'none';

            currentEmail = emailInput.value.trim();
            
            var formData = new FormData();
            formData.append('intent', 'send_otp');
            formData.append('email', currentEmail);

            fetch(window.location.pathname, { method: 'POST', body: formData })
            .then(function(r) { return r.json(); })
            .then(function(data) {
              setSendingOtpLoading(false);
              if(data.success) {
                emailForm.style.display = 'none';
                verifyForm.style.display = 'block';
                displayEmail.innerText = currentEmail;
                var inputs = document.querySelectorAll('#otp-inputs input');
                if(inputs.length > 0) inputs[0].focus();
              } else {
                document.getElementById('otp-error').innerText = data.error || 'Something went wrong';
                document.getElementById('otp-error').style.display = 'block';
              }
            })
            .catch(function(e) {
              setSendingOtpLoading(false);
              document.getElementById('otp-error').innerText = 'Network error. Try again.';
              document.getElementById('otp-error').style.display = 'block';
            });
          });
        }

        // Step 2: Handle OTP Input Navigation & Submission
        var otpInputs = Array.from(document.querySelectorAll('#otp-inputs input'));
        var verifyingText = document.getElementById('verifying-text');

        function submitOtp() {
          var code = otpInputs.map(function(i) { return i.value; }).join('');
          if (code.length !== 6) return;

          otpInputs.forEach(function(i) { i.disabled = true; });
          verifyingText.style.display = 'block';
          document.getElementById('verify-error').style.display = 'none';

          var formData = new FormData();
          formData.append('intent', 'verify_otp');
          formData.append('email', currentEmail);
          formData.append('code', code);

          fetch(window.location.pathname, { method: 'POST', body: formData })
          .then(function(r) { return r.json(); })
          .then(function(data) {
            if(data.success && data.token) {
              localStorage.setItem('pk_session', data.token);
              if (data.customer) {
                var cName = data.customer.name || [data.customer.firstName, data.customer.lastName].filter(Boolean).join(' ').trim() || '';
                if (cName) localStorage.setItem('pk_user_name', cName);
                if (data.customer.email) localStorage.setItem('pk_user_email', data.customer.email);
                localStorage.setItem('pk_checkout_info', JSON.stringify({
                  email: data.customer.email,
                  firstName: data.customer.firstName || '',
                  lastName: data.customer.lastName || ''
                }));
              }
              function finishLogin() {
                if (typeof isPopup !== 'undefined' && isPopup) {
                  document.getElementById('otp-verify-form').innerHTML = '<h2 class="pk-otp-title" style="text-align: center; margin-top: 20px;">Login Successful!</h2><p style="text-align: center; color: #595961;">Please wait...</p>';
                } else {
                  document.cookie = "pk_session=" + data.token + "; path=/; max-age=" + (7*24*60*60);
                  if (typeof pkShowLoader === 'function') pkShowLoader();
                  var targetDest = data.redirect || "/apps/purrkins/dashboard";
                  if (targetDest.indexOf('/apps/purrkins/dashboard') !== -1 && targetDest.indexOf('session=') === -1) {
                    targetDest += (targetDest.indexOf('?') === -1 ? '?' : '&') + 'session=' + encodeURIComponent(data.token);
                  }
                  window.location.href = targetDest;
                }
              }

              // Pass session wishlist to customer storage after login
              var pendingWl = [];
              try {
                pendingWl = JSON.parse(localStorage.getItem('pk_session_wishlist') || sessionStorage.getItem('pk_session_wishlist') || '[]');
              } catch (e) {}

              if (Array.isArray(pendingWl) && pendingWl.length > 0) {
                fetch('/apps/purrkins/wishlist?session=' + encodeURIComponent(data.token), {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ action: 'merge', product_ids: pendingWl })
                })
                  .then(function () {
                    try {
                      localStorage.removeItem('pk_session_wishlist');
                      sessionStorage.removeItem('pk_session_wishlist');
                    } catch (e) {}
                    finishLogin();
                  })
                  .catch(function () {
                    finishLogin();
                  });
              } else {
                finishLogin();
              }
            } else {
              resetOtpForm(data.error || 'Invalid code');
            }
          })
          .catch(function(e) {
            resetOtpForm('Network error. Try again.');
          });
        }

        function resetOtpForm(errorMsg) {
          otpInputs.forEach(function(i) { i.disabled = false; i.value = ''; });
          verifyingText.style.display = 'none';
          document.getElementById('verify-error').innerText = errorMsg;
          document.getElementById('verify-error').style.display = 'block';
          otpInputs[0].focus();
        }

        otpInputs.forEach(function(input, index) {
          // Handle paste
          input.addEventListener('paste', function(e) {
            e.preventDefault();
            var pastedData = (e.clipboardData || window.clipboardData).getData('text');
            var numericData = pastedData.replace(/\\D/g, '').slice(0, 6);
            if (numericData.length > 0) {
              for (var i = 0; i < numericData.length; i++) {
                if (otpInputs[index + i]) {
                  otpInputs[index + i].value = numericData[i];
                }
              }
              var nextInput = otpInputs[index + numericData.length];
              if (nextInput) nextInput.focus();
              else if (numericData.length === 6) submitOtp();
            }
          });

          // Handle input
          input.addEventListener('input', function(e) {
            if (this.value.length === 1) {
              var nextInput = otpInputs[index + 1];
              if (nextInput) {
                nextInput.focus();
              } else {
                this.blur();
                submitOtp();
              }
            }
          });

          // Handle backspace
          input.addEventListener('keydown', function(e) {
            if (e.key === 'Backspace' && this.value.length === 0) {
              var prevInput = otpInputs[index - 1];
              if (prevInput) {
                prevInput.focus();
                prevInput.value = '';
              }
            }
          });
        });

        var backBtn = document.getElementById('otp-back-btn');
        if (backBtn) {
          backBtn.addEventListener('click', function(e) {
            e.preventDefault();
            verifyForm.style.display = 'none';
            emailForm.style.display = 'block';
            setSendingOtpLoading(false);
            otpInputs.forEach(function(i) { i.value = ''; });
            document.getElementById('verify-error').style.display = 'none';
            if (emailInput) emailInput.focus();
          });
        }
      })();
    </script>
  `;

  return new Response(liquidTemplate, {
    headers: {
      "Content-Type": "application/liquid",
      "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0",
      "Content-Security-Policy": "frame-ancestors 'self' https://*.myshopify.com;",
      "X-Frame-Options": "ALLOWALL"
    },
  });
};
