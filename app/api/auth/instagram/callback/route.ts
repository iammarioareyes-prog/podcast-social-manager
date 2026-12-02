import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const code = searchParams.get("code");
  const error = searchParams.get("error");
  const appUrl = "https://iamm-podcast-mgr-v1.vercel.app";

  if (error || !code) {
    console.error("Instagram auth error:", error);
    return NextResponse.redirect(`${appUrl}/settings?error=instagram_auth_failed`);
  }

  try {
    const supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    );

    const appId = process.env.INSTAGRAM_APP_ID!;
    const appSecret = process.env.INSTAGRAM_APP_SECRET!;
    const redirectUri = process.env.INSTAGRAM_REDIRECT_URI!;

    const tokenRes = await fetch("https://graph.facebook.com/v21.0/oauth/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: appId,
        client_secret: appSecret,
        redirect_uri: redirectUri,
        code,
      }),
    });

    const tokenData = await tokenRes.json();
    if (tokenData.error) {
      console.error("Instagram token error:", tokenData);
      return NextResponse.redirect(`${appUrl}/settings?error=instagram_token_failed`);
    }

    const shortLivedToken = tokenData.access_token;

    const longTokenRes = await fetch(
      `https://graph.facebook.com/v21.0/oauth/access_token?grant_type=fb_exchange_token&client_id=${appId}&client_secret=${appSecret}&fb_exchange_token=${shortLivedToken}`
    );
    const longTokenData = await longTokenRes.json();
    const accessToken = longTokenData.access_token || shortLivedToken;
    const expiresIn = longTokenData.expires_in || 5183944;

    const pagesRes = await fetch(
      `https://graph.facebook.com/v21.0/me/accounts?access_token=${accessToken}`
    );
    const pagesData = await pagesRes.json();
    const pages = pagesData.data || [];

    const igAccounts: { accountId: string; username: string; pageAccessToken: string }[] = [];
    for (const page of pages) {
      const igRes = await fetch(
        `https://graph.facebook.com/v21.0/${page.id}?fields=instagram_business_account&access_token=${page.access_token}`
      );
      const igData = await igRes.json();
      if (igData.instagram_business_account?.id) {
        const igUserRes = await fetch(
          `https://graph.facebook.com/v21.0/${igData.instagram_business_account.id}?fields=username,name&access_token=${page.access_token}`
        );
        const igUserData = await igUserRes.json();
        igAccounts.push({
          accountId: igData.instagram_business_account.id,
          username: igUserData.username || igUserData.name || igData.instagram_business_account.id,
          pageAccessToken: page.access_token,
        });
      }
    }

    if (igAccounts.length === 0) {
      console.error("No Instagram Business Account found");
      return NextResponse.redirect(`${appUrl}/settings?error=instagram_no_business_account`);
    }

    const preferredUsername = process.env.INSTAGRAM_PREFERRED_USERNAME?.toLowerCase();
    const chosen = (preferredUsername
      ? igAccounts.find((a) => a.username.toLowerCase() === preferredUsername)
      : null) ?? igAccounts[0];

    const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();

    const payload = {
      platform: "instagram" as const,
      access_token: chosen.pageAccessToken,
      refresh_token: null,
      token_expires_at: expiresAt,
      platform_user_id: chosen.accountId,
      platform_username: chosen.username,
      is_connected: true,
      metadata: {
        instagram_account_id: chosen.accountId,
        username: chosen.username,
      },
      updated_at: new Date().toISOString(),
    };

    const { error: upsertErr } = await supabase
      .from("platform_connections")
      .upsert(payload, { onConflict: "platform" });

    if (upsertErr) {
      const { data: existing } = await supabase
        .from("platform_connections")
        .select("id")
        .eq("platform", "instagram")
        .limit(1)
        .maybeSingle();

      if (existing?.id) {
        await supabase.from("platform_connections").update(payload).eq("id", existing.id);
      } else {
        await supabase.from("platform_connections").insert(payload);
      }
    }

    return NextResponse.redirect(`${appUrl}/settings?success=instagram_connected`);
  } catch (err) {
    console.error("Instagram callback error:", err);
    return NextResponse.redirect(`${appUrl}/settings?error=instagram_callback_error`);
  }
}
