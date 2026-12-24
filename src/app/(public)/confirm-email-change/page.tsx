"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { EmailLinkActionCard } from "@/components/email-link-action-card";
import { NoReferrerMeta } from "@/components/no-referrer-meta";

function ConfirmEmailChangeContent() {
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
            This email change link is invalid or missing.
          </p>
          <Button asChild>
            <Link href="/profile">Go to Profile</Link>
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <EmailLinkActionCard
      endpoint="/api/auth/confirm-email-change"
      token={token}
      title="Confirm your new email"
      description="Press the button to make this your sign-in email address. If you did not ask for this change, close this page."
      buttonLabel="Confirm my new email"
      pendingLabel="Confirming..."
    />
  );
}

export default function ConfirmEmailChangePage() {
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
        <ConfirmEmailChangeContent />
      </Suspense>
    </>
  );
}
