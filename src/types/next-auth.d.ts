import "next-auth";

declare module "next-auth" {
  interface User {
    id: string;
    role: string;
    forcePasswordChange: boolean;
    isEmailVerified: boolean;
  }
  interface Session {
    user: {
      id: string;
      email: string;
      name: string;
      role: string;
      forcePasswordChange: boolean;
      isEmailVerified: boolean;
    };
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    id: string;
    role: string;
    forcePasswordChange: boolean;
    isEmailVerified: boolean;
    /** WebAuthnCredential row that started a passkey sign-in (#4614). Absent otherwise. */
    passkeyCredentialId?: string;
  }
}
