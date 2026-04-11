export const CLERK_PUBLISHABLE_KEY = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string;

export const INSTAGRAM_CONFIG = {
  clientId: import.meta.env.VITE_INSTAGRAM_CLIENT_ID as string,
  oauthCallbackPath: "/api/instagram/oauth/callback",
  scope: "instagram_business_basic,instagram_business_manage_messages,instagram_business_manage_comments,instagram_business_content_publish,instagram_business_manage_insights"
};
