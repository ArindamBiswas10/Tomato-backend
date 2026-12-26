import { Role } from "../../common/auth";

export type Status =
  | "PLACED" | "ACCEPTED" | "READY" | "PICKED_UP" | "DELIVERED" | "CANCELLED";

// from -> [{ to, kaun kar sakta hai }]
const RULES: Record<Status, { to: Status; roles: Role[] }[]> = {
  PLACED:    [{ to: "ACCEPTED",  roles: ["restaurant", "admin"] },
              { to: "CANCELLED", roles: ["customer", "restaurant", "admin"] }],
  ACCEPTED:  [{ to: "READY",     roles: ["restaurant", "admin"] },
              { to: "CANCELLED", roles: ["customer", "restaurant", "admin"] }],
  READY:     [{ to: "PICKED_UP", roles: ["rider", "admin"] },
              { to: "CANCELLED", roles: ["customer", "restaurant", "admin"] }],
  PICKED_UP: [{ to: "DELIVERED", roles: ["rider", "admin"] }],
  DELIVERED: [],
  CANCELLED: [],
};

export function checkTransition(from: Status, to: Status, role: Role): "ok" | "illegal" | "forbidden" {
  const rule = RULES[from].find((r) => r.to === to);
  if (!rule) return "illegal";               // ye move hota hi nahi
  return rule.roles.includes(role) ? "ok" : "forbidden";   // move hota hai, par tum nahi kar sakte
}