"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { EmailLinkActionCard } from "@/components/email-link-action-card";
import { NoReferrerMeta } from "@/components/no-referrer-meta";

function VerifyEmailContent() {
  const searchParams = useSearchParams();
  const token = searchParams.get("token");

  if (!token) {
    return (
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle headingLevel={1} className="text-center">Invalid Link</CardTitle>
        </CardHeader>
        <CardContent className="text-center space-y-4">
          <p className="text-muted-foreground">
            This verification link is invalid or missing.
          </p>
          <Button asChild>
            <Link href="/login">Go to Login</Link>
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <EmailLinkActionCard
      endpoint="/api/auth/verify-email"
      token={token}
      title="Verify your email"
      description="Press the button to verify the email address on your account."
      buttonLabel="Verify my email"
      pendingLabel="Verifying..."
    />
  );
}

export default function VerifyEmailPage() {
  return (
    <>
      <NoReferrerMeta />
      <Suspense fallback={
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle headingLevel={1} className="text-center">Loading...</CardTitle>
          </CardHeader>
        </Card>
      }>
        <VerifyEmailContent />
      </Suspense>
    </>
  );
}
