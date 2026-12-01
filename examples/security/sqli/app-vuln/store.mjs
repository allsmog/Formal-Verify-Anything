import { DatabaseSync } from 'node:sqlite';

export function createStore() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL, role TEXT NOT NULL);');
  db.exec("INSERT INTO users (id, username, role) VALUES (1, 'alice', 'member'), (2, 'bob', 'admin');");
  db.exec('CREATE TABLE orders (id INTEGER PRIMARY KEY, item TEXT NOT NULL, amount INTEGER NOT NULL);');
  db.exec("INSERT INTO orders (id, item, amount) VALUES (101, 'notebook', 12), (102, 'lamp', 45);");
  db.exec('CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, price INTEGER NOT NULL);');
  db.exec("INSERT INTO products (id, name, category, price) VALUES (1, 'pencil', 'office', 2), (2, 'chair', 'office', 120);");

  function buildUserQuery(name) {
    return `SELECT id, username, role FROM users WHERE username = '${name}'`;
  }

  function searchUsers(name) {
    const sql = buildUserQuery(name);
    return db.prepare(sql).all();
  }

  function getOrderById(orderId) {
    return db.prepare('SELECT id, item, amount FROM orders WHERE id = ?').get(orderId);
  }

  function listProducts(category, sortBy) {
    const orderCol = sortBy === 'price' ? 'price' : 'name';
    return db.prepare(`SELECT id, name, price FROM products WHERE category = ? ORDER BY ${orderCol}`).all(category);
  }

  return { searchUsers, getOrderById, listProducts, close: () => db.close() };
}
