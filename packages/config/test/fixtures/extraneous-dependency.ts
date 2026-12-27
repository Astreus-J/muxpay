// Deliberately imports a package this workspace does not declare.
import { z } from "zod";

export const nameSchema = z.string();
