import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

// Pages that require authentication — redirect to /login if no session cookie present
const PROTECTED_PAGES = [
  "/dashboard",
  "/schedule",
  "/settings",
  "/analytics",
  "/content",
  "/strategy",
];

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  const isProtectedPage = PROTECTED_PAGES.some(
    (p) => pathname === p || pathname.startsWith(p + "/")
  );

  if (!isProtectedPage) {
    return NextResponse.next();
  }

  // Check for Supabase session cookie (sb-*-auth-token)
  const hasSession = request.cookies.getAll().some(
    (c) => c.name.includes("-auth-token")
  );

  if (!hasSession) {
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("next", pathname);
    return NextResponse.redirect(loginUrl);
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
