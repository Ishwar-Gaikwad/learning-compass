import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import app from '../src/app.js';
import { User } from '../src/models/User.js';
import { Course } from '../src/models/Course.js';
import { Topic } from '../src/models/Topic.js';
import { Material } from '../src/models/Material.js';
import { storageService } from '../src/services/storage/storageService.js';
import { S3StorageProvider } from '../src/services/storage/S3StorageProvider.js';
import { errorMiddleware } from '../src/middleware/error.middleware.js';

const TEST_JWT_SECRET = 'test_jwt_secret_for_material_upload_tests_32chars';

const teacherAId = new mongoose.Types.ObjectId();
const teacherBId = new mongoose.Types.ObjectId();
const studentId = new mongoose.Types.ObjectId();
const courseAId = new mongoose.Types.ObjectId();
const otherCourseId = new mongoose.Types.ObjectId();
const topicAId = new mongoose.Types.ObjectId();
const topicOtherCourseId = new mongoose.Types.ObjectId();

const makeToken = (id) => jwt.sign({ id: id.toString() }, TEST_JWT_SECRET, { expiresIn: '1h' });

const createStacksPdfBuffer = () => {
  const targetSize = 76492; // ~74.7 KB
  const header = Buffer.from('%PDF-1.4\n% Stacks lecture notes test fixture\n');
  const footer = Buffer.from('\n%%EOF\n');
  const filler = Buffer.alloc(targetSize - header.length - footer.length, ' ');
  return Buffer.concat([header, filler, footer]);
};

const run = async () => {
  console.log('=== Starting Comprehensive Material Upload Tests ===\n');

  const originalEnv = {
    JWT_SECRET: process.env.JWT_SECRET,
    NODE_ENV: process.env.NODE_ENV
  };
  const originalMethods = {
    userFindById: User.findById,
    courseFindById: Course.findById,
    topicFindById: Topic.findById,
    materialCreate: Material.create,
    storageProvider: storageService.provider
  };

  process.env.JWT_SECRET = TEST_JWT_SECRET;
  process.env.NODE_ENV = 'production';

  // Stub records
  const usersById = new Map([
    [teacherAId.toString(), { _id: teacherAId, role: 'teacher', isActive: true, email: 'teacherA@test.com' }],
    [teacherBId.toString(), { _id: teacherBId, role: 'teacher', isActive: true, email: 'teacherB@test.com' }],
    [studentId.toString(), { _id: studentId, role: 'student', isActive: true, email: 'student@test.com' }]
  ]);

  const coursesById = new Map([
    [courseAId.toString(), { _id: courseAId, teacherId: teacherAId, title: 'Data Structures' }],
    [otherCourseId.toString(), { _id: otherCourseId, teacherId: teacherAId, title: 'Algorithms' }]
  ]);

  const topicsById = new Map([
    [topicAId.toString(), { _id: topicAId, courseId: courseAId, title: 'Stacks' }],
    [topicOtherCourseId.toString(), { _id: topicOtherCourseId, courseId: otherCourseId, title: 'Graphs' }]
  ]);

  User.findById = async (id) => usersById.get(id?.toString()) || null;
  Course.findById = async (id) => coursesById.get(id?.toString()) || null;
  Topic.findById = async (id) => topicsById.get(id?.toString()) || null;

  let savedFiles = [];
  let deletedKeys = [];
  let dbCreateImpl = async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc });
  Material.create = async (doc) => dbCreateImpl(doc);

  const mockStorageProvider = {
    async saveFile({ buffer, originalName, mimeType, teacherId }) {
      const storageKey = `materials/${teacherId.toString()}/${Date.now()}_${originalName}`;
      savedFiles.push({ storageKey, size: buffer.length, originalName, mimeType });
      return {
        storageKey,
        fileUrl: `https://mock-storage.example.com/${storageKey}`
      };
    },
    async deleteFile(storageKey) {
      deletedKeys.push(storageKey);
      return true;
    },
    async getFileBuffer() {
      throw new Error('Not used in upload test');
    },
    async getFileUrl(storageKey) {
      return `https://mock-storage.example.com/${storageKey}`;
    }
  };
  storageService.setProvider(mockStorageProvider);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/api/v1`;

  const teacherAToken = makeToken(teacherAId);
  const teacherBToken = makeToken(teacherBId);
  const studentToken = makeToken(studentId);
  const stacksPdf = createStacksPdfBuffer();

  let passed = 0;
  let failed = 0;

  const check = async (name, fn) => {
    savedFiles = [];
    deletedKeys = [];
    storageService.setProvider(mockStorageProvider);
    dbCreateImpl = async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc });

    try {
      await fn();
      passed += 1;
      console.log(`  PASS: ${name}`);
    } catch (err) {
      failed += 1;
      console.error(`  FAIL: ${name}`);
      console.error(`    ${err.stack || err.message}`);
    }
  };

  try {
    // 1. Successful PDF upload (stacks.pdf ~74.7 KB)
    await check('1. Successful stacks.pdf (74.7 KB) upload returns 202 and saves record', async () => {
      const form = new FormData();
      form.append('file', new Blob([stacksPdf], { type: 'application/pdf' }), 'stacks.pdf');
      form.append('title', 'Stacks Lecture Notes');

      const res = await fetch(`${baseUrl}/courses/${courseAId}/topics/${topicAId}/materials`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${teacherAToken}` },
        body: form
      });
      const json = await res.json();

      assert.equal(res.status, 202);
      assert.equal(json.success, true);
      assert.equal(json.data.material.title, 'Stacks Lecture Notes');
      assert.equal(json.data.material.originalFileName, 'stacks.pdf');
      assert.equal(json.data.material.fileType, 'pdf');
      assert.equal(json.data.material.mimeType, 'application/pdf');
      assert.equal(json.data.material.fileSizeBytes, stacksPdf.length);
      assert.equal(json.data.material.status, 'uploaded');
      assert.equal(savedFiles.length, 1);
      assert.equal(savedFiles[0].size, stacksPdf.length);
    });

    // 2. Invalid file type (JS script & unsupported .txt)
    await check('2a. Rejects prohibited .js file with 400 INVALID_FILE_TYPE', async () => {
      const form = new FormData();
      form.append('file', new Blob(['console.log("x")'], { type: 'text/javascript' }), 'script.js');

      const res = await fetch(`${baseUrl}/courses/${courseAId}/topics/${topicAId}/materials`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${teacherAToken}` },
        body: form
      });
      const json = await res.json();

      assert.equal(res.status, 400);
      assert.equal(json.errorCode, 'INVALID_FILE_TYPE');
      assert.equal(savedFiles.length, 0);
    });

    await check('2b. Rejects unsupported .txt file with 400 INVALID_FILE_TYPE', async () => {
      const form = new FormData();
      form.append('file', new Blob(['hello world'], { type: 'text/plain' }), 'notes.txt');

      const res = await fetch(`${baseUrl}/courses/${courseAId}/topics/${topicAId}/materials`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${teacherAToken}` },
        body: form
      });
      const json = await res.json();

      assert.equal(res.status, 400);
      assert.equal(json.errorCode, 'INVALID_FILE_TYPE');
      assert.equal(savedFiles.length, 0);
    });

    // 3. Missing file / wrong field name / empty file / wrong content-type
    await check('3a. Rejects multipart request missing file with 400 MISSING_FILE', async () => {
      const form = new FormData();
      form.append('title', 'No File Attached');

      const res = await fetch(`${baseUrl}/courses/${courseAId}/topics/${topicAId}/materials`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${teacherAToken}` },
        body: form
      });
      const json = await res.json();

      assert.equal(res.status, 400);
      assert.equal(json.errorCode, 'MISSING_FILE');
    });

    await check('3b. Rejects file sent under wrong field name with 400 MISSING_FILE', async () => {
      const form = new FormData();
      form.append('document', new Blob([stacksPdf], { type: 'application/pdf' }), 'stacks.pdf');

      const res = await fetch(`${baseUrl}/courses/${courseAId}/topics/${topicAId}/materials`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${teacherAToken}` },
        body: form
      });
      const json = await res.json();

      assert.equal(res.status, 400);
      assert.equal(json.errorCode, 'MISSING_FILE');
    });

    await check('3c. Rejects empty 0-byte PDF with 400 EMPTY_FILE', async () => {
      const form = new FormData();
      form.append('file', new Blob([], { type: 'application/pdf' }), 'empty.pdf');

      const res = await fetch(`${baseUrl}/courses/${courseAId}/topics/${topicAId}/materials`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${teacherAToken}` },
        body: form
      });
      const json = await res.json();

      assert.equal(res.status, 400);
      assert.equal(json.errorCode, 'EMPTY_FILE');
    });

    await check('3d. Rejects non-multipart JSON Content-Type with 400 INVALID_CONTENT_TYPE', async () => {
      const res = await fetch(`${baseUrl}/courses/${courseAId}/topics/${topicAId}/materials`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${teacherAToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ title: 'Wrong Content Type' })
      });
      const json = await res.json();

      assert.equal(res.status, 400);
      assert.equal(json.errorCode, 'INVALID_CONTENT_TYPE');
    });

    // 4. Invalid course/topic ID & relationship mismatch
    await check('4a. Rejects malformed courseId with 400 INVALID_COURSE_ID', async () => {
      const form = new FormData();
      form.append('file', new Blob([stacksPdf], { type: 'application/pdf' }), 'stacks.pdf');

      const res = await fetch(`${baseUrl}/courses/not-an-object-id/topics/${topicAId}/materials`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${teacherAToken}` },
        body: form
      });
      const json = await res.json();

      assert.equal(res.status, 400);
      assert.equal(json.errorCode, 'INVALID_COURSE_ID');
    });

    await check('4b. Rejects malformed topicId with 400 INVALID_TOPIC_ID', async () => {
      const form = new FormData();
      form.append('file', new Blob([stacksPdf], { type: 'application/pdf' }), 'stacks.pdf');

      const res = await fetch(`${baseUrl}/courses/${courseAId}/topics/bad-topic-id/materials`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${teacherAToken}` },
        body: form
      });
      const json = await res.json();

      assert.equal(res.status, 400);
      assert.equal(json.errorCode, 'INVALID_TOPIC_ID');
    });

    await check('4c. Rejects nonexistent courseId with 404 COURSE_NOT_FOUND', async () => {
      const missingCourseId = new mongoose.Types.ObjectId();
      const form = new FormData();
      form.append('file', new Blob([stacksPdf], { type: 'application/pdf' }), 'stacks.pdf');

      const res = await fetch(`${baseUrl}/courses/${missingCourseId}/topics/${topicAId}/materials`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${teacherAToken}` },
        body: form
      });
      const json = await res.json();

      assert.equal(res.status, 404);
      assert.equal(json.errorCode, 'COURSE_NOT_FOUND');
    });

    await check('4d. Rejects topic belonging to a different course with 400 INVALID_TOPIC_COURSE_RELATION', async () => {
      const form = new FormData();
      form.append('file', new Blob([stacksPdf], { type: 'application/pdf' }), 'stacks.pdf');

      const res = await fetch(`${baseUrl}/courses/${courseAId}/topics/${topicOtherCourseId}/materials`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${teacherAToken}` },
        body: form
      });
      const json = await res.json();

      assert.equal(res.status, 400);
      assert.equal(json.errorCode, 'INVALID_TOPIC_COURSE_RELATION');
    });

    // 5. Unauthorized teacher / student / unauthenticated
    await check('5a. Rejects unauthenticated request with 401 UNAUTHORIZED', async () => {
      const form = new FormData();
      form.append('file', new Blob([stacksPdf], { type: 'application/pdf' }), 'stacks.pdf');

      const res = await fetch(`${baseUrl}/courses/${courseAId}/topics/${topicAId}/materials`, {
        method: 'POST',
        body: form
      });
      const json = await res.json();

      assert.equal(res.status, 401);
      assert.equal(json.errorCode, 'UNAUTHORIZED');
    });

    await check('5b. Rejects student role with 403', async () => {
      const form = new FormData();
      form.append('file', new Blob([stacksPdf], { type: 'application/pdf' }), 'stacks.pdf');

      const res = await fetch(`${baseUrl}/courses/${courseAId}/topics/${topicAId}/materials`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${studentToken}` },
        body: form
      });

      assert.equal(res.status, 403);
    });

    await check('5c. Rejects Teacher B uploading to Teacher A course with 403 FORBIDDEN', async () => {
      const form = new FormData();
      form.append('file', new Blob([stacksPdf], { type: 'application/pdf' }), 'stacks.pdf');

      const res = await fetch(`${baseUrl}/courses/${courseAId}/topics/${topicAId}/materials`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${teacherBToken}` },
        body: form
      });
      const json = await res.json();

      assert.equal(res.status, 403);
      assert.equal(json.errorCode, 'FORBIDDEN');
      assert.equal(savedFiles.length, 0);
    });

    // 6. Storage failure (Supabase HTTP 540 Project Paused & generic S3 error)
    await check('6a. Maps Supabase HTTP 540 Project Paused to 503 STORAGE_UNAVAILABLE without leaking internals', async () => {
      const pausedS3Client = {
        async send() {
          const err = new Error('@aws-sdk XML parse error: unexpected content.');
          err.$metadata = { httpStatusCode: 540 };
          err.$response = { body: 'Project paused. Please unpause the project before proceeding.' };
          throw err;
        }
      };

      storageService.setProvider(new S3StorageProvider({
        bucketName: 'learning_compass-materials',
        endpoint: 'https://example.storage.supabase.co/storage/v1/s3',
        region: 'ap-northeast-2',
        client: pausedS3Client
      }));

      const form = new FormData();
      form.append('file', new Blob([stacksPdf], { type: 'application/pdf' }), 'stacks.pdf');

      const res = await fetch(`${baseUrl}/courses/${courseAId}/topics/${topicAId}/materials`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${teacherAToken}` },
        body: form
      });
      const json = await res.json();

      assert.equal(res.status, 503);
      assert.equal(json.errorCode, 'STORAGE_UNAVAILABLE');
      assert.doesNotMatch(json.message, /aws-sdk|XML parse|supabase|ysldyeemsxqrbkqduoah/i);
    });

    await check('6b. Maps generic S3 upload error to 502 STORAGE_UPLOAD_FAILED without leaking internals', async () => {
      const failingS3Client = {
        async send() {
          const err = new Error('NoSuchBucket: secret-internal-bucket');
          err.name = 'NoSuchBucket';
          err.$metadata = { httpStatusCode: 404 };
          throw err;
        }
      };

      storageService.setProvider(new S3StorageProvider({
        bucketName: 'secret-internal-bucket',
        endpoint: 'https://example.storage.supabase.co/storage/v1/s3',
        region: 'ap-northeast-2',
        client: failingS3Client
      }));

      const form = new FormData();
      form.append('file', new Blob([stacksPdf], { type: 'application/pdf' }), 'stacks.pdf');

      const res = await fetch(`${baseUrl}/courses/${courseAId}/topics/${topicAId}/materials`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${teacherAToken}` },
        body: form
      });
      const json = await res.json();

      assert.equal(res.status, 502);
      assert.equal(json.errorCode, 'STORAGE_UPLOAD_FAILED');
      assert.doesNotMatch(json.message, /NoSuchBucket|secret-internal-bucket/i);
    });

    // 7. Database failure after storage upload triggers cleanup and hides sensitive details
    await check('7. DB failure after storage upload cleans up stored file and masks error in production', async () => {
      dbCreateImpl = async () => {
        throw new Error('MongoServerError: internal replica set connection string leaked');
      };

      const form = new FormData();
      form.append('file', new Blob([stacksPdf], { type: 'application/pdf' }), 'stacks.pdf');

      const res = await fetch(`${baseUrl}/courses/${courseAId}/topics/${topicAId}/materials`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${teacherAToken}` },
        body: form
      });
      const json = await res.json();

      assert.equal(res.status, 500);
      assert.equal(json.message, 'Internal Server Error');
      assert.equal(savedFiles.length, 1);
      assert.deepEqual(deletedKeys, [savedFiles[0].storageKey]);
    });

    // 8. Mongoose CastError maps to 400 INVALID_ID
    await check('8. errorMiddleware maps Mongoose CastError to 400 INVALID_ID', async () => {
      const castErr = new Error('Cast to ObjectId failed');
      castErr.name = 'CastError';
      castErr.path = 'courseId';
      let capturedStatus = null;
      let capturedBody = null;
      const mockRes = {
        status(code) {
          capturedStatus = code;
          return this;
        },
        json(body) {
          capturedBody = body;
          return this;
        }
      };

      errorMiddleware(castErr, { method: 'POST', originalUrl: '/test' }, mockRes, () => {});

      assert.equal(capturedStatus, 400);
      assert.equal(capturedBody.errorCode, 'INVALID_ID');
    });

    // 9. Exact 10MB file with multipart overhead succeeds (fixes off-by-headers bug)
    await check('9. Exact 10MB PDF succeeds despite multipart header overhead', async () => {
      const tenMb = Buffer.alloc(10 * 1024 * 1024, 'A');
      const form = new FormData();
      form.append('file', new Blob([tenMb], { type: 'application/pdf' }), 'exact_10mb.pdf');
      form.append('title', 'Exact 10MB PDF');

      const res = await fetch(`${baseUrl}/courses/${courseAId}/topics/${topicAId}/materials`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${teacherAToken}` },
        body: form
      });
      const json = await res.json();

      assert.equal(res.status, 202);
      assert.equal(json.data.material.fileSizeBytes, 10 * 1024 * 1024);
    });

    // 10. Oversized file (> 10MB) rejected
    await check('10. Rejects oversized 10.5MB PDF with 400 FILE_TOO_LARGE', async () => {
      const oversized = Buffer.alloc(Math.floor(10.5 * 1024 * 1024), 'A');
      const form = new FormData();
      form.append('file', new Blob([oversized], { type: 'application/pdf' }), 'too_large.pdf');

      const res = await fetch(`${baseUrl}/courses/${courseAId}/topics/${topicAId}/materials`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${teacherAToken}` },
        body: form
      });
      const json = await res.json();

      assert.equal(res.status, 400);
      assert.equal(json.errorCode, 'FILE_TOO_LARGE');
      assert.equal(savedFiles.length, 0);
    });

    console.log(`\n=== Comprehensive Material Upload Tests: ${passed}/${passed + failed} Passed ===`);
    if (failed > 0) {
      process.exitCode = 1;
    }
  } finally {
    User.findById = originalMethods.userFindById;
    Course.findById = originalMethods.courseFindById;
    Topic.findById = originalMethods.topicFindById;
    Material.create = originalMethods.materialCreate;
    storageService.setProvider(originalMethods.storageProvider);
    process.env.JWT_SECRET = originalEnv.JWT_SECRET;
    process.env.NODE_ENV = originalEnv.NODE_ENV;
    await new Promise((resolve) => server.close(resolve));
  }
};

run().catch((err) => {
  console.error('Test runner crashed:', err);
  process.exit(1);
});
