import { createContext } from "react";
import type { Page } from "./data";

/** The resolved page remains available in preview and presentation hosts. */
export const PageDefinition = createContext<Page | undefined>(undefined);
