// Alle Routen-Module der Bereiche (übergreifende Routen wie $batch, Suche, Webhooks hängt app.ts ein).
import type { FastifyInstance } from "fastify";
import { meRoutes } from "./me.js";
import { mailRoutes } from "./mail.js";
import { externalAccountRoutes } from "./external-accounts.js";
import { calendarRoutes } from "./calendar.js";
import { contactRoutes } from "./contacts.js";
import { todoRoutes } from "./todo.js";
import { filesRoutes } from "./files.js";
import { directoryRoutes } from "./directory.js";
import { reportRoutes } from "./reports.js";
import { adminRoutes } from "./admin.js";
import { peopleRoutes } from "./people.js";
import { approvalRoutes } from "./approvals.js";

export const routeModules: ((app: FastifyInstance) => Promise<void>)[] = [
  reportRoutes,
  adminRoutes,
  peopleRoutes,
  meRoutes,
  mailRoutes,
  externalAccountRoutes,
  calendarRoutes,
  contactRoutes,
  todoRoutes,
  filesRoutes,
  directoryRoutes,
  approvalRoutes,
];
