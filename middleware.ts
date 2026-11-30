import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

// Auth is handled client-side via Supabase localStorage tokens.
// Middleware passes all routes through — no server-side session check needed.
export function middleware(request: NextRequest) {
  return NextResponse.next();
}

export const config = {
  matcher: [],
};
