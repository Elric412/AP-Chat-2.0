import { z } from 'zod';

// Values that cross the JSON-RPC boundary in either direction. The protocol
// is open-ended: server results, client requests and configuration payloads
// do not share one shape, so this is the honest type at the transport edge.
// Every consumer must parse with the schemas below before branching on the
// value; nothing inside the manager may treat a wire value as a domain type.
export type WireValue = string | number | boolean | null | undefined | WireValue[] | { [key: string]: WireValue };
export type WireObject = { [key: string]: WireValue };

export const WireValueSchema: z.ZodType<WireValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.undefined(),
    z.array(WireValueSchema),
    z.record(z.string(), WireValueSchema),
  ]),
);

export const PositionSchema = z.object({
  line: z.number().int().min(0),
  character: z.number().int().min(0),
});

export const RangeSchema = z.object({
  start: PositionSchema,
  end: PositionSchema,
});

export const LocationSchema = z.object({
  uri: z.string(),
  range: RangeSchema,
});

export const LocationLinkSchema = z.object({
  targetUri: z.string(),
  targetRange: RangeSchema,
  targetSelectionRange: RangeSchema.optional(),
  originSelectionRange: RangeSchema.optional(),
});

export const LocationOrLinkSchema = z.union([LocationSchema, LocationLinkSchema]);
export type LocationOrLinkWire = z.infer<typeof LocationOrLinkSchema>;

export const MarkupContentSchema = z.object({
  kind: z.string().optional(),
  value: z.string(),
});

export const HoverSchema = z.object({
  contents: z.union([
    z.string(),
    MarkupContentSchema,
    z.array(z.union([z.string(), MarkupContentSchema])),
  ]),
  range: RangeSchema.optional(),
});

export const DocumentSymbolWireSchema: z.ZodType<DocumentSymbolWire> = z.object({
  name: z.string(),
  kind: z.number(),
  range: RangeSchema,
  selectionRange: RangeSchema,
  children: z.lazy(() => z.array(DocumentSymbolWireSchema)).optional(),
  deprecated: z.boolean().optional(),
});

export interface DocumentSymbolWire {
  name: string;
  kind: number;
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  selectionRange: { start: { line: number; character: number }; end: { line: number; character: number } };
  children?: DocumentSymbolWire[];
  deprecated?: boolean;
}

export const SymbolInformationWireSchema = z.object({
  name: z.string(),
  kind: z.number(),
  location: LocationSchema,
  containerName: z.string().optional(),
});
export type SymbolInformationWire = z.infer<typeof SymbolInformationWireSchema>;

export const WorkspaceSymbolWireSchema = z.union([
  SymbolInformationWireSchema,
  z.object({
    name: z.string(),
    kind: z.number(),
    location: LocationSchema,
    containerName: z.string().optional(),
    data: WireValueSchema.optional(),
  }),
]);

export const CallHierarchyItemWireSchema = z.object({
  name: z.string(),
  kind: z.number(),
  uri: z.string(),
  range: RangeSchema,
  selectionRange: RangeSchema,
  tags: z.array(z.number()).optional(),
  detail: z.string().optional(),
  data: WireValueSchema.optional(),
});
export type CallHierarchyItemWire = z.infer<typeof CallHierarchyItemWireSchema>;

export const CallHierarchyIncomingWireSchema = z.object({
  from: CallHierarchyItemWireSchema,
  fromRanges: z.array(RangeSchema),
});

export const CallHierarchyOutgoingWireSchema = z.object({
  to: CallHierarchyItemWireSchema,
  fromRanges: z.array(RangeSchema),
});

export const DiagnosticWireSchema = z.object({
  range: RangeSchema,
  severity: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).optional(),
  code: z.union([z.string(), z.number()]).optional(),
  codeDescription: z.object({ href: z.string() }).optional(),
  source: z.string().optional(),
  message: z.string(),
  relatedInformation: z
    .array(z.object({ location: LocationSchema, message: z.string() }))
    .optional(),
  tags: z.array(z.number()).optional(),
  data: WireValueSchema.optional(),
});
export type DiagnosticWire = z.infer<typeof DiagnosticWireSchema>;

export const DiagnosticReportWireSchema = z.object({
  kind: z.enum(['full', 'unchanged']),
  resultId: z.string().optional(),
  items: z.array(DiagnosticWireSchema).optional(),
});

export const PublishDiagnosticsWireSchema = z.object({
  uri: z.string(),
  version: z.number().nullable().optional(),
  diagnostics: z.array(DiagnosticWireSchema),
});

export const LogMessageWireSchema = z.object({
  type: z.number(),
  message: z.string(),
});

export const ProgressWireSchema = z.object({
  token: z.union([z.string(), z.number()]),
  value: WireValueSchema.optional(),
});

export const ConfigurationRequestWireSchema = z.object({
  items: z.array(z.object({ scopeUri: z.string().optional(), section: z.string().optional() })),
});

export const ApplyEditRequestWireSchema = z.object({
  edit: WireValueSchema,
});

export const ExecuteCommandRequestWireSchema = z.object({
  command: z.string(),
  arguments: z.array(WireValueSchema).optional(),
});

export const FileOperationWireSchema = z.object({
  files: z.array(z.object({ uri: z.string() })),
});
export type FileOperationWire = z.infer<typeof FileOperationWireSchema>;

export const RegistrationWireSchema = z.object({
  registrations: z
    .array(
      z.object({
        id: z.string(),
        method: z.string(),
        registerOptions: z.record(z.string(), WireValueSchema).optional(),
      }),
    )
    .optional(),
});

export const UnregistrationWireSchema = z.object({
  unregisterations: z.array(z.object({ id: z.string(), method: z.string() })).optional(),
});

export function parseArrayOf<T>(schema: z.ZodType<T>, value: WireValue): T[] {
  if (!Array.isArray(value)) return [];
  const out: T[] = [];
  for (const item of value) {
    const parsed = schema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

export const InitializeResultWireSchema = z.object({
  capabilities: z.record(z.string(), WireValueSchema),
  serverInfo: z.object({ name: z.string().optional(), version: z.string().optional() }).optional(),
});
export type InitializeResultWire = z.infer<typeof InitializeResultWireSchema>;
