import { DatabaseManager, generateId } from '../src/db.js';

// Without these variables the server's own databases would be filled with test data
for (const name of ['MEMORY_DB_PATH', 'MEMORY_GLOBAL_DB_PATH']) {
  if (!process.env[name]) {
    console.error(`Nothing was changed. Set ${name} to a database for test data first.`);
    process.exit(1);
  }
}

const db = DatabaseManager.getInstance();
const stored = db
  .prepare('SELECT (SELECT COUNT(*) FROM main.memory) + (SELECT COUNT(*) FROM global.memory)')
  .pluck()
  .get() as number;
if (stored > 0) {
  console.error(`Nothing was changed. These databases already hold ${stored} memories.`);
  DatabaseManager.close();
  process.exit(1);
}

console.log('Seeding Local and Global Databases...');

const numNodes = 10;
const localNodes: string[] = [];
const globalNodes: string[] = [];

try {
  db.exec('BEGIN TRANSACTION');

  // Insert Local Nodes
  for (let i = 0; i < numNodes; i++) {
    const id = generateId();
    localNodes.push(id);
    const metadata = JSON.stringify({ category: 'local_test', index: i });

    db.prepare(`
      INSERT INTO main.memory (id, text, metadata, importance)
      VALUES (?, ?, ?, ?)
    `).run(id, `Local memory node ${i} covering some context.`, metadata, 0.6);
  }

  // Insert Global Nodes
  for (let i = 0; i < numNodes; i++) {
    const id = generateId();
    globalNodes.push(id);
    const metadata = JSON.stringify({ category: 'global_test', index: i });

    db.prepare(`
      INSERT INTO global.memory (id, text, metadata, importance)
      VALUES (?, ?, ?, ?)
    `).run(id, `Global memory node ${i} covering overarching context.`, metadata, 0.8);
  }

  // Create Edges (Local to Local)
  for (let i = 0; i < numNodes - 1; i++) {
    db.prepare(`
      INSERT INTO main.edges (id, source_id, target_id, relation_type, metadata)
      VALUES (?, ?, ?, ?, ?)
    `).run(generateId(), localNodes[i], localNodes[i + 1], 'RELATES_TO', '{}');
  }

  // Create Edges (Global to Global)
  for (let i = 0; i < numNodes - 1; i++) {
    db.prepare(`
      INSERT INTO global.edges (id, source_id, target_id, relation_type, metadata)
      VALUES (?, ?, ?, ?, ?)
    `).run(generateId(), globalNodes[i], globalNodes[i + 1], 'RELATES_TO', '{}');
  }

  db.exec('COMMIT');
  console.log('Seeding completed successfully!');
} catch (error) {
  db.exec('ROLLBACK');
  console.error('Seeding failed:', error);
} finally {
  DatabaseManager.close();
}
