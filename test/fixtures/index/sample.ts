import { Request, Response } from "express";
import type { Foo } from "./foo";

export interface Config {
  port: number;
  host: string;
}

export type ID = string | number;
export enum Direction { Up, Down }
export const PORT: number = 3000;

export class Service {
  private routes: Map<string, Function>;
  process(input: string): string {
    return input;
  }
  get?<K>(key: K): K { return key; }
}

export function handler(req: Request): Response {
  return new Response();
}
