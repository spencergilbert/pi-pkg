import fs from "node:fs";
const path = require("path");

function greet(name) {
  return `hi ${name}`;
}

class Store {
  constructor() { this.items = []; }
  add(item) { this.items.push(item); }
}

module.exports = { greet, Store };
