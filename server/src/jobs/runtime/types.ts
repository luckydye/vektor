type Capability = (...args: never[]) => unknown;

export type CapabilityTable = Record<string, Capability>;
