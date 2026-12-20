/**
 * Every alert source, in the order the dashboard and the digest list them.
 * Adding a kind of alert is one entry in one of the four section files.
 */
import type { AlertSource } from "../types";
import { TAPROOM_SOURCES } from "./taproom";
import { PRODUCTION_SOURCES } from "./production";
import { FINANCE_SOURCES } from "./finance";
import { SETTINGS_SOURCES } from "./settings";

export const ALERT_SOURCES: AlertSource[] = [...TAPROOM_SOURCES, ...PRODUCTION_SOURCES, ...FINANCE_SOURCES, ...SETTINGS_SOURCES];
