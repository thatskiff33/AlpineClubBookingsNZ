"use client";

import { createContext, useContext } from "react";

import type { AdminPermissionMatrix } from "@/lib/admin-permissions";

const AdminPreviewContext = createContext<AdminPermissionMatrix | null>(null);

/**
 * Present only while a preview is on screen. No provider, and the edit and
 * view hooks keep reading the session.
 */
export function AdminPreviewProvider({
  matrix,
  children,
}: {
  matrix: AdminPermissionMatrix;
  children: React.ReactNode;
}) {
  return (
    <AdminPreviewContext.Provider value={matrix}>
      {children}
    </AdminPreviewContext.Provider>
  );
}

/** The previewed matrix, or null when this render is not inside a preview. */
export function useAdminPreviewMatrix(): AdminPermissionMatrix | null {
  return useContext(AdminPreviewContext);
}

/** Wraps children in the provider only while a preview matrix is present. */
export function AdminPreviewFrame({
  matrix,
  children,
}: {
  matrix: AdminPermissionMatrix | null;
  children: React.ReactNode;
}) {
  if (!matrix) return children;
  return <AdminPreviewProvider matrix={matrix}>{children}</AdminPreviewProvider>;
}
