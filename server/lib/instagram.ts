import axios from "axios";
import type { Request } from "express";

const INSTAGRAM_BASE_URL = process.env.INSTAGRAM_BASE_URL || "https://graph.facebook.com/v19.0";
const INSTAGRAM_TOKEN_URL = process.env.INSTAGRAM_TOKEN_URL || "https://api.instagram.com/oauth/access_token";
const FACEBOOK_GRAPH_URL = "https://graph.facebook.com/v21.0";
const INSTAGRAM_GRAPH_URL = "https://graph.instagram.com/v21.0";

export async function lookupInstagramUserId(username: string): Promise<string | null> {
  const cleanUsername = username.replace('@', '').trim();
  
  if (!cleanUsername) {
    console.log("Empty username provided");
    return null;
  }
  
  console.log(`Looking up Instagram User ID for: @${cleanUsername}`);
  
  try {
    const url = `https://www.instagram.com/${cleanUsername}/?__a=1&__d=1`;
    
    const response = await axios.get(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.5",
        "Connection": "keep-alive",
      },
      timeout: 10000,
    });
    
    const text = typeof response.data === 'string' ? response.data : JSON.stringify(response.data);
    
    const match = text.match(/"profile_id":"(\d+)"/);
    
    if (match && match[1]) {
      console.log(`Found User ID for @${cleanUsername}: ${match[1]}`);
      return match[1];
    }
    
    const userIdMatch = text.match(/"user_id":"(\d+)"/);
    if (userIdMatch && userIdMatch[1]) {
      console.log(`Found User ID (alt) for @${cleanUsername}: ${userIdMatch[1]}`);
      return userIdMatch[1];
    }
    
    const pkMatch = text.match(/"pk":"(\d+)"/);
    if (pkMatch && pkMatch[1]) {
      console.log(`Found User ID (pk) for @${cleanUsername}: ${pkMatch[1]}`);
      return pkMatch[1];
    }
    
    const idMatch = text.match(/"id":"(\d+)"/);
    if (idMatch && idMatch[1]) {
      console.log(`Found User ID (id) for @${cleanUsername}: ${idMatch[1]}`);
      return idMatch[1];
    }
    
    console.log(`User ID not found in response for @${cleanUsername}`);
    return null;
  } catch (error: any) {
    console.error(`Error looking up User ID for @${cleanUsername}:`, error?.message);
    
    if (error?.response?.status === 404) {
      console.log(`User @${cleanUsername} not found (404)`);
    } else if (error?.response?.status === 429) {
      console.log(`Rate limited when looking up @${cleanUsername}`);
    }
    
    return null;
  }
}

export function getFacebookCallbackUrl(req: Request): string {
  if (process.env.NEXT_PUBLIC_HOST_URL) {
    return `${process.env.NEXT_PUBLIC_HOST_URL}/api/facebook/oauth/callback`;
  }
  const host = req.get("host") || "localhost:5000";
  const isSecure =
    req.protocol === "https" ||
    host.includes(".replit.dev") ||
    host.includes(".replit.app") ||
    host.includes(".vercel.app") ||
    host.includes(".now.sh") ||
    host.includes(".onrender.com");
  const protocol = isSecure ? "https" : req.protocol;
  return `${protocol}://${host}/api/facebook/oauth/callback`;
}

export async function exchangeFacebookCodeForToken(code: string, redirectUri: string) {
  const response = await axios.get(`${FACEBOOK_GRAPH_URL}/oauth/access_token`, {
    params: {
      client_id: process.env.FACEBOOK_APP_ID || process.env.INSTAGRAM_CLIENT_ID,
      client_secret: process.env.FACEBOOK_APP_SECRET || process.env.INSTAGRAM_CLIENT_SECRET,
      redirect_uri: redirectUri,
      code: code
    }
  });
  return response.data;
}

export async function getFacebookLongLivedToken(shortLivedToken: string) {
  const response = await axios.get(`${FACEBOOK_GRAPH_URL}/oauth/access_token`, {
    params: {
      grant_type: "fb_exchange_token",
      client_id: process.env.FACEBOOK_APP_ID || process.env.INSTAGRAM_CLIENT_ID,
      client_secret: process.env.FACEBOOK_APP_SECRET || process.env.INSTAGRAM_CLIENT_SECRET,
      fb_exchange_token: shortLivedToken
    }
  });
  return response.data;
}

export async function getFacebookPages(accessToken: string) {
  const response = await axios.get(`${FACEBOOK_GRAPH_URL}/me/accounts`, {
    params: {
      access_token: accessToken,
      fields: "id,name,access_token,instagram_business_account"
    }
  });
  return response.data.data || [];
}

export async function getInstagramBusinessAccount(pageAccessToken: string, pageId: string) {
  try {
    const response = await axios.get(`${FACEBOOK_GRAPH_URL}/${pageId}`, {
      params: {
        access_token: pageAccessToken,
        fields: "instagram_business_account{id,username}"
      }
    });
    return response.data.instagram_business_account;
  } catch (error: any) {
    console.error("Error getting Instagram business account:", error?.response?.data || error?.message);
    return null;
  }
}

export function getInstagramCallbackUrl(req: Request): string {
  if (process.env.NEXT_PUBLIC_HOST_URL) {
    return `${process.env.NEXT_PUBLIC_HOST_URL}/api/instagram/oauth/callback`;
  }
  const host = req.get("host") || "localhost:5000";
  const isSecure =
    req.protocol === "https" ||
    host.includes(".replit.dev") ||
    host.includes(".replit.app") ||
    host.includes(".vercel.app") ||
    host.includes(".now.sh") ||
    host.includes(".onrender.com");
  const protocol = isSecure ? "https" : req.protocol;
  return `${protocol}://${host}/api/instagram/oauth/callback`;
}

export interface InstagramTokenResponse {
  access_token: string;
  user_id: number;
  expires_in?: number;
}

export async function exchangeCodeForToken(code: string, redirectUri: string): Promise<InstagramTokenResponse> {
  const params = new URLSearchParams();
  params.append("client_id", process.env.INSTAGRAM_CLIENT_ID || "");
  params.append("client_secret", process.env.INSTAGRAM_CLIENT_SECRET || "");
  params.append("grant_type", "authorization_code");
  params.append("redirect_uri", redirectUri);
  params.append("code", code);

  console.log("[exchangeCodeForToken] Using redirect_uri:", redirectUri);
  console.log("[exchangeCodeForToken] client_id:", process.env.INSTAGRAM_CLIENT_ID ? "set" : "MISSING");
  console.log("[exchangeCodeForToken] client_secret:", process.env.INSTAGRAM_CLIENT_SECRET ? "set" : "MISSING");

  try {
    const response = await axios.post(INSTAGRAM_TOKEN_URL, params, {
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      }
    });
    return response.data;
  } catch (error: any) {
    // Extract Instagram's actual error message from the response body
    const igError = error?.response?.data;
    const detail = igError?.error_message || igError?.error?.message || igError?.message || JSON.stringify(igError);
    const status = error?.response?.status;
    console.error(`[exchangeCodeForToken] Failed (${status}):`, igError);
    throw new Error(`Instagram token exchange failed (${status}): ${detail}`);
  }
}

export async function getInstagramUserInfo(accessToken: string, userId: string) {
  // Try Instagram Graph API endpoint first (for Business accounts)
  try {
    const response = await axios.get(`https://graph.instagram.com/me`, {
      params: {
        fields: "id,username,account_type",
        access_token: accessToken
      }
    });
    return response.data;
  } catch (error: any) {
    console.log("Instagram /me endpoint failed, trying user ID endpoint:", error?.message);
    // Fall back to user ID endpoint
    try {
      const response = await axios.get(`https://graph.instagram.com/${userId}`, {
        params: {
          fields: "id,username,account_type",
          access_token: accessToken
        }
      });
      return response.data;
    } catch (error2: any) {
      console.log("Instagram user ID endpoint failed, returning basic info");
      // If both fail, return basic info from the token exchange
      return {
        id: userId,
        username: `instagram_user_${userId}`,
        account_type: "BUSINESS"
      };
    }
  }
}

export async function getLongLivedToken(shortLivedToken: string) {
  try {
    console.log("Attempting to exchange for long-lived token...");
    
    // For Instagram Business API, use Facebook Graph API endpoint for token exchange
    // Instagram Basic Display API is deprecated as of December 2024
    const response = await axios.get(`${FACEBOOK_GRAPH_URL}/oauth/access_token`, {
      params: {
        grant_type: "fb_exchange_token",
        client_id: process.env.INSTAGRAM_CLIENT_ID,
        client_secret: process.env.INSTAGRAM_CLIENT_SECRET,
        fb_exchange_token: shortLivedToken
      }
    });
    
    console.log("Long-lived token obtained via Facebook Graph API, expires in:", response.data.expires_in, "seconds");
    return response.data;
  } catch (error: any) {
    console.error("Failed to get long-lived token via Facebook Graph API:", error?.response?.data || error?.message);
    
    // Fallback: try Instagram Graph API endpoint (in case short-lived token is from older flow)
    try {
      console.log("Trying Instagram Graph API endpoint as fallback...");
      const response = await axios.get(`https://graph.instagram.com/access_token`, {
        params: {
          grant_type: "ig_exchange_token",
          client_secret: process.env.INSTAGRAM_CLIENT_SECRET,
          access_token: shortLivedToken
        }
      });
      console.log("Long-lived token obtained via Instagram Graph API, expires in:", response.data.expires_in, "seconds");
      return response.data;
    } catch (fallbackError: any) {
      console.error("Instagram Graph API fallback also failed:", fallbackError?.response?.data || fallbackError?.message);
      throw error; // Throw original error
    }
  }
}

export async function refreshLongLivedToken(currentToken: string) {
  try {
    console.log("Refreshing long-lived token...");
    const response = await axios.get(`https://graph.instagram.com/refresh_access_token`, {
      params: {
        grant_type: "ig_refresh_token",
        access_token: currentToken
      }
    });
    console.log("Token refreshed, new expiry:", response.data.expires_in, "seconds");
    return response.data;
  } catch (error: any) {
    console.error("Failed to refresh token:", error?.response?.data || error?.message);
    throw error;
  }
}

export interface DMButton {
  type: "web_url";
  url: string;
  title: string;
}

export interface DMLink {
  label?: string;
  url: string;
  isButton?: boolean;
}

export interface SendDMOptions {
  accessToken: string;
  recipientId: string;
  message: string;
  buttons?: DMButton[];
  igBusinessAccountId?: string;
  pageAccessToken?: string;
}

export interface SendDMWithButtonsOptions {
  accessToken: string;
  recipientId: string;
  message: string;
  links?: DMLink[];
  igBusinessAccountId?: string;
  pageAccessToken?: string;
}

// ─────────────────────────────────────────────
// Internal helpers
// ─────────────────────────────────────────────

/** Post a single payload to one endpoint. Throws on failure. */
async function postToEndpoint(
  endpoint: string,
  token: string,
  recipientId: string,
  payload: Record<string, unknown>
): Promise<unknown> {
  const response = await axios.post(
    endpoint,
    { recipient: { id: recipientId }, message: payload },
    { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } }
  );
  return response.data;
}

/**
 * Attempt to send a Generic Template (web_url buttons).
 * Returns the API response on success, throws on failure.
 *
 * Rules enforced by Instagram/Meta:
 *  - title     max 80 chars
 *  - subtitle  max 80 chars
 *  - buttons   max 3 per element
 *  - btn.title max 20 chars
 */
async function tryGenericTemplate(
  endpoint: string,
  token: string,
  recipientId: string,
  messageText: string,
  buttons: DMButton[]
): Promise<unknown> {
  const title = messageText.substring(0, 80);
  const subtitle = messageText.length > 80 ? messageText.substring(80, 160) : undefined;

  const payload: Record<string, unknown> = {
    attachment: {
      type: "template",
      payload: {
        template_type: "generic",
        elements: [
          {
            title,
            ...(subtitle ? { subtitle } : {}),
            buttons: buttons.slice(0, 3).map((btn) => ({
              type: "web_url",
              url: btn.url,
              title: btn.title.substring(0, 20),
            })),
          },
        ],
      },
    },
  };

  return postToEndpoint(endpoint, token, recipientId, payload);
}

/** Send a plain-text message to one endpoint. */
async function sendPlainText(
  endpoint: string,
  token: string,
  recipientId: string,
  text: string
): Promise<unknown> {
  return postToEndpoint(endpoint, token, recipientId, { text });
}

/**
 * Core DM sender.
 *
 * Strategy when buttons are present:
 *  1. PRIMARY  – Generic Template via primary endpoint (ig-business or /me)
 *  2. FALLBACK – If template fails:
 *       a. Send the message text as plain text
 *       b. Send each button link as a separate message: "[Label]: [URL]"
 *     Both fallback steps try the primary endpoint first, then the alternate.
 */
async function coreSendDM(
  recipientId: string,
  messageText: string,
  buttons: DMButton[] | undefined,
  primaryEndpoint: string,
  primaryToken: string,
  altEndpoint?: string,
  altToken?: string
): Promise<unknown> {
  // ── No buttons → plain text ──────────────────────────────────────────────
  if (!buttons || buttons.length === 0) {
    try {
      return await sendPlainText(primaryEndpoint, primaryToken, recipientId, messageText);
    } catch (err: any) {
      if (altEndpoint && altToken) {
        console.log("Plain text primary failed, trying alternate endpoint...");
        return await sendPlainText(altEndpoint, altToken, recipientId, messageText);
      }
      throw err;
    }
  }

  // ── Buttons present → try Generic Template first ─────────────────────────
  console.log(`Attempting Generic Template with ${buttons.length} button(s) for recipient ${recipientId}`);

  try {
    const result = await tryGenericTemplate(primaryEndpoint, primaryToken, recipientId, messageText, buttons);
    console.log("Generic Template sent successfully:", result);
    return result;
  } catch (templateErr: any) {
    const errMsg = templateErr?.response?.data?.error?.message || templateErr?.message;
    console.warn(`Generic Template failed (${errMsg}). Falling back to plain-text + link messages.`);

    // Try alternate endpoint for the template before giving up on it
    if (altEndpoint && altToken) {
      try {
        const altResult = await tryGenericTemplate(altEndpoint, altToken, recipientId, messageText, buttons);
        console.log("Generic Template sent via alternate endpoint:", altResult);
        return altResult;
      } catch (altErr: any) {
        console.warn("Generic Template also failed on alternate endpoint. Using text fallback.");
      }
    }

    // ── Text fallback: message + per-button link messages ───────────────────
    let lastResult: unknown;

    // Step 1: send the main message text
    try {
      lastResult = await sendPlainText(primaryEndpoint, primaryToken, recipientId, messageText);
    } catch (e: any) {
      if (altEndpoint && altToken) {
        lastResult = await sendPlainText(altEndpoint, altToken, recipientId, messageText);
      } else throw e;
    }

    // Step 2: send each button as "[Label]: [URL]"
    for (const btn of buttons) {
      const linkMsg = `${btn.title}: ${btn.url}`;
      try {
        lastResult = await sendPlainText(primaryEndpoint, primaryToken, recipientId, linkMsg);
        console.log(`Sent button link as text: ${linkMsg}`);
      } catch (e: any) {
        if (altEndpoint && altToken) {
          try {
            lastResult = await sendPlainText(altEndpoint, altToken, recipientId, linkMsg);
          } catch (e2: any) {
            console.error(`Failed to send button link "${btn.title}":`, e2?.response?.data?.error || e2?.message);
          }
        }
      }
    }

    return lastResult;
  }
}

// ─────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────

/**
 * Send a DM — optionally with web_url buttons via Generic Template.
 * Tries Facebook Graph API endpoint first, falls back to Instagram Graph API.
 */
export async function sendDirectMessage(
  accessTokenOrOptions: string | SendDMOptions,
  recipientId?: string,
  message?: string,
  buttons?: DMButton[]
): Promise<unknown> {
  let options: SendDMOptions;

  if (typeof accessTokenOrOptions === "string") {
    options = { accessToken: accessTokenOrOptions, recipientId: recipientId!, message: message!, buttons };
  } else {
    options = accessTokenOrOptions;
  }

  const { accessToken, igBusinessAccountId, pageAccessToken } = options;
  const tokenToUse = pageAccessToken || accessToken;

  const primaryEndpoint = igBusinessAccountId
    ? `${FACEBOOK_GRAPH_URL}/${igBusinessAccountId}/messages`
    : `${INSTAGRAM_GRAPH_URL}/me/messages`;

  const altEndpoint = igBusinessAccountId ? `${INSTAGRAM_GRAPH_URL}/me/messages` : undefined;
  const altToken = igBusinessAccountId ? accessToken : undefined;

  console.log(`Sending DM to ${options.recipientId} via ${primaryEndpoint}`);

  return coreSendDM(
    options.recipientId,
    options.message,
    options.buttons,
    primaryEndpoint,
    tokenToUse,
    altEndpoint,
    altToken
  );
}

/**
 * Send a DM with optional DMLink[] configuration.
 * Links marked isButton=true are sent as Generic Template buttons.
 * Plain links (no isButton) are appended to the message text.
 */
export async function sendDirectMessageWithButtons(
  accessTokenOrOptions: string | SendDMWithButtonsOptions,
  recipientId?: string,
  message?: string,
  links?: DMLink[]
): Promise<unknown> {
  let options: SendDMWithButtonsOptions;

  if (typeof accessTokenOrOptions === "string") {
    options = { accessToken: accessTokenOrOptions, recipientId: recipientId!, message: message!, links };
  } else {
    options = accessTokenOrOptions;
  }

  const buttonLinks: DMButton[] = [];
  const plainLinks: DMLink[] = [];

  for (const link of options.links || []) {
    if (link.isButton && link.label) {
      buttonLinks.push({ type: "web_url", url: link.url, title: link.label });
    } else {
      plainLinks.push(link);
    }
  }

  // Append non-button links to the message text
  let fullMessage = options.message;
  if (plainLinks.length > 0) {
    fullMessage += "\n\n" + plainLinks.map((l) => (l.label ? `${l.label}: ${l.url}` : l.url)).join("\n");
  }

  return sendDirectMessage({
    accessToken: options.accessToken,
    recipientId: options.recipientId,
    message: fullMessage.trim(),
    buttons: buttonLinks.length > 0 ? buttonLinks : undefined,
    igBusinessAccountId: options.igBusinessAccountId,
    pageAccessToken: options.pageAccessToken,
  });
}

export async function getUserMedia(accessToken: string, userId: string) {
  try {
    const response = await axios.get(`https://graph.instagram.com/${userId}/media`, {
      params: {
        fields: "id,caption,media_type,permalink,thumbnail_url,timestamp",
        access_token: accessToken,
        limit: 50
      }
    });
    return response.data.data || [];
  } catch (error: any) {
    console.error("Error fetching Instagram media:", error?.message);
    return [];
  }
}

export async function sendPrivateReply(accessToken: string, igBusinessAccountId: string, commentId: string, message: string) {
  try {
    console.log("Attempting to send private reply to comment:", commentId);
    console.log("Message:", message);
    console.log("Using IG Business Account ID:", igBusinessAccountId);
    
    // Try Instagram Graph API first (works with Instagram access token)
    try {
      console.log("Trying Instagram Graph API endpoint...");
      const response = await axios.post(
        `${INSTAGRAM_GRAPH_URL}/me/messages`,
        {
          recipient: { comment_id: commentId },
          message: { text: message },
        },
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
        }
      );
      console.log("Private reply sent successfully via Instagram Graph API:", response.data);
      return response.data;
    } catch (igError: any) {
      console.log("Instagram Graph API failed:", igError?.response?.data?.error?.message || igError?.message);
      
      // Fallback to Facebook Graph API
      console.log("Trying Facebook Graph API endpoint...");
      const response = await axios.post(
        `${FACEBOOK_GRAPH_URL}/${igBusinessAccountId}/messages`,
        {
          recipient: {
            comment_id: commentId,
          },
          message: {
            text: message,
          },
        },
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
        }
      );
      console.log("Private reply sent successfully via Facebook Graph API:", response.data);
      return response.data;
    }
  } catch (error: any) {
    const errorData = error?.response?.data?.error;
    console.error("Error sending private reply:", errorData || error?.message);
    console.error("Status:", error?.response?.status);
    console.error("Comment ID:", commentId);
    
    // Provide helpful error messages
    if (errorData?.code === 100) {
      console.error("This error usually means:");
      console.error("1. Instagram account needs to be Business/Creator type");
      console.error("2. Instagram must be connected to a Facebook Page");
      console.error("3. Messaging API needs to be enabled in Meta Developer Console");
    }
    
    throw error;
  }
}

export async function getCommentDetails(accessToken: string, commentId: string) {
  try {
    const response = await axios.get(`${INSTAGRAM_BASE_URL}/${commentId}`, {
      params: {
        fields: "id,text,username,from,media",
        access_token: accessToken
      }
    });
    return response.data;
  } catch (error: any) {
    console.error("Error fetching comment details:", error?.message);
    return null;
  }
}

export async function replyToComment(accessToken: string, commentId: string, message: string) {
  try {
    console.log("Replying to comment:", commentId);
    console.log("Reply message:", message);
    
    const response = await axios.post(
      `${INSTAGRAM_GRAPH_URL}/${commentId}/replies`,
      {
        message: message
      },
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json"
        }
      }
    );
    
    console.log("Comment reply sent successfully:", response.data);
    return response.data;
  } catch (error: any) {
    const errorData = error?.response?.data?.error;
    console.error("Error replying to comment:", errorData || error?.message);
    console.error("Status:", error?.response?.status);
    
    if (error?.response?.status === 400) {
      console.log("Trying Facebook Graph API endpoint as fallback...");
      try {
        const fbResponse = await axios.post(
          `${FACEBOOK_GRAPH_URL}/${commentId}/replies`,
          {
            message: message
          },
          {
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "Content-Type": "application/json"
            }
          }
        );
        console.log("Comment reply sent via Facebook API:", fbResponse.data);
        return fbResponse.data;
      } catch (fbError: any) {
        console.error("Facebook API fallback also failed:", fbError?.response?.data || fbError?.message);
        throw fbError;
      }
    }
    throw error;
  }
}
