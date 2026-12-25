const marker = "before … unicode";
// second … marker
export interface AfterUnicode {
  label: string;
}
export async function afterUnicode(value: string): Promise<string> {
  return value;
}
