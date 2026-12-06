export interface EmbeddedModelLicense {
  name: string;
  source: string;
  text: string;
}

export function embed(texts: string[]): Promise<number[][]>;

export function embeddedModelLicenses(): EmbeddedModelLicense[];
