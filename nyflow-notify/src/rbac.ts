import type { Actor, UserRole } from "./types.js";

export type Permission =
  | "incidents:read"
  | "incidents:ack"
  | "incidents:resolve"
  | "rules:read"
  | "rules:write"
  | "rules:dry_run"
  | "routes:test"
  | "deliveries:read"
  | "deliveries:retry"
  | "deliveries:reconcile"
  | "deliveries:pause"
  | "secrets:manage";

const ROLE_PERMISSIONS: Record<UserRole, ReadonlySet<Permission>> = {
  EXECUTIVE: new Set(["incidents:read", "rules:read"]),
  UNIT_LEAD: new Set(["incidents:read", "incidents:ack", "rules:read"]),
  QUALITY_TEAM: new Set(["incidents:read", "rules:read", "deliveries:read"]),
  // PRD Section 4: Separate rule management from secret management
  NOTIFY_ADMIN: new Set([
    "incidents:read",
    "incidents:ack",
    "incidents:resolve",
    "rules:read",
    "rules:write",
    "rules:dry_run",
    "routes:test",
    "deliveries:read",
    "deliveries:reconcile",
    "deliveries:pause",
  ]),
  IT_OPERATOR: new Set([
    "incidents:read",
    "incidents:ack",
    "incidents:resolve",
    "rules:read",
    "routes:test",
    "deliveries:read",
    "deliveries:reconcile",
    "deliveries:pause",
    "deliveries:retry",
    "secrets:manage",
  ]),
  // PRD Section 4: Research team has NO Notify admin or operational access by default
  RESEARCH_TEAM: new Set(),
};

export type AuthzResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string };

export function authorize(
  actor: Actor,
  permission: Permission,
  targetScope?: string,
): AuthzResult {
  const perms = ROLE_PERMISSIONS[actor.role];
  if (!perms.has(permission)) {
    return {
      allowed: false,
      reason: `role_${actor.role}_lacks_${permission}`,
    };
  }
  // Unit leads can only ACK incidents belonging to their assigned units
  if (actor.role === "UNIT_LEAD" && permission === "incidents:ack" && targetScope) {
    if (!actor.units || !actor.units.includes(targetScope)) {
      return {
        allowed: false,
        reason: `unit_lead_not_assigned_to_${targetScope}`,
      };
    }
  }
  return { allowed: true };
}
