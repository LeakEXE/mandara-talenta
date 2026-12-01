const express = require('express');
const router = express.Router();
const { auth, checkInputAccess, superAdminOnly, checkPermission, approverForScope } = require('../middleware/auth');
const db = require('../config/database');
const multer = require('multer');
const { evidenceFileFilter, EVIDENCE_LIMITS, EVIDENCE_MAX_FILES } = require('../utils/evidenceUpload');
const crypto = require('crypto');
const path = require('path');
const { calculatePelanggaranPoints } = require('../constants/points');
const { resolveStudentIdByNis } = require('../utils/ipt');
const {
    uploadedPaths,
    attachEvidence,
    listEvidence,
    replaceEvidence,
    updateEvidenceSelection,
    parseEvidenceIdList,
    validateEvidenceSelection,
    withEvidenceUploadCleanup,
    deleteEvidenceForRecord,
    moveEvidenceToApproved,
    deleteEvidenceFilesIfOrphan
} = require('../utils/evidenceStore');
const { ensureUploadSubdir } = require('../utils/paths');
const { recomputeAndStoreIpt, purgeRecordHistory, recordLifecycleKeterangans } = require('../utils/ipt');

// Configure multer for file uploads
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, ensureUploadSubdir('pelanggaran'));
    },
    filename: (req, file, cb) => {
        cb(null, `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${path.extname(file.originalname)}`);
    }
});

const upload = multer({ storage: storage, fileFilter: evidenceFileFilter, limits: EVIDENCE_LIMITS });

// Get all pelanggaran (for approvals) — server-side pagination + filters
router.get('/all', auth, async (req, res) => {
    try {
        const page = Math.max(parseInt(req.query.page) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 200);
        const offset = (page - 1) * limit;

        const where = [];
        const params = [];

        if (req.query.search) {
            where.push('(p.nama ILIKE ? OR p.nis ILIKE ? OR p.keterangan ILIKE ? OR p.jenis_pelanggaran ILIKE ? OR p.status ILIKE ?)');
            const q = `%${req.query.search}%`;
            params.push(q, q, q, q, q);
        }
        if (req.query.status && req.query.status !== 'semua') {
            where.push('p.status = ?');
            params.push(req.query.status);
        }
        if (req.query.jenis_pelanggaran && req.query.jenis_pelanggaran !== 'semua') {
            where.push('p.jenis_pelanggaran = ?');
            params.push(req.query.jenis_pelanggaran);
        }
        if (req.query.date_from) {
            where.push('p.created_at >= ?');
            params.push(req.query.date_from);
        }
        if (req.query.date_to) {
            where.push('p.created_at <= ?');
            params.push(req.query.date_to);
        }

        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

        const [countRows] = await db.query(`SELECT COUNT(*) as total FROM pelanggaran p ${whereSql}`, params);
        const total = countRows[0].total;

        const [pelanggaran] = await db.query(`
            SELECT p.*, u.nama as user_name 
            FROM pelanggaran p 
            JOIN users u ON p.user_id = u.id 
            ${whereSql}
            ORDER BY p.created_at DESC
            LIMIT ? OFFSET ?
        `, [...params, limit, offset]);

        await attachEvidence(pelanggaran, 'pelanggaran');
        res.json({
            data: pelanggaran,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit)
            }
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server error' });
    }
});

// Get user's pelanggaran
router.get('/user/:userId', auth, async (req, res) => {
    try {
        const [pelanggaran] = await db.query(
            'SELECT * FROM pelanggaran WHERE user_id = ? AND status = ? ORDER BY created_at DESC',
            [req.params.userId, 'approved']
        );
        await attachEvidence(pelanggaran, 'pelanggaran');
        res.json(pelanggaran);
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server error' });
    }
});

// Create pelanggaran
router.post('/', auth, checkPermission('pelanggaran'), withEvidenceUploadCleanup(upload.array('foto', EVIDENCE_MAX_FILES), 'pelanggaran'), async (req, res) => {
    try {
        const { nama, nis, kelas, grha, keterangan, jenis_pelanggaran } = req.body;
        const fotoPaths = uploadedPaths(req, 'pelanggaran');

        const point_dikurangi = await calculatePelanggaranPoints(jenis_pelanggaran);
        const userId = await resolveStudentIdByNis(nis, req.user.id);

        const [result] = await db.query(
            'INSERT INTO pelanggaran (user_id, submitted_by, nama, nis, kelas, grha, keterangan, foto, jenis_pelanggaran, point_dikurangi) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [userId, req.user.id, nama, nis, kelas, grha, keterangan, fotoPaths[0] || null, jenis_pelanggaran, point_dikurangi]
        );
        await replaceEvidence('pelanggaran', result.insertId, fotoPaths);

        await db.query(
            'INSERT INTO activity_logs (user_id, action, details) VALUES (?, ?, ?)',
            [req.user.id, 'SUBMIT_PELANGGARAN', `Submitted pelanggaran: ${jenis_pelanggaran}`]
        );

        res.status(201).json({ message: 'Pelanggaran submitted for approval', id: result.insertId });
    } catch (error) {
        console.error(error);
        const status = error.statusCode || 500;
        res.status(status).json({ message: status >= 500 ? 'Server error' : error.message });
    }
});

// Approve pelanggaran
router.put('/:id/approve', auth, superAdminOnly, async (req, res) => {
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        const pelanggaranId = req.params.id;

        const [pelanggaran] = await conn.query(
            'SELECT * FROM pelanggaran WHERE id = ? AND status = ?',
            [pelanggaranId, 'pending']
        );
        if (pelanggaran.length === 0) {
            await conn.rollback();
            return res.status(404).json({ message: 'Pelanggaran not found or already processed' });
        }

        const pelanggaranData = pelanggaran[0];
        const sourceEvidence = await listEvidence('pelanggaran', pelanggaranId, conn.query);
        const movedEvidence = moveEvidenceToApproved(sourceEvidence.map((item) => item.path), 'pelanggaran');
        const finalEvidence = sourceEvidence.map((item) => movedEvidence.get(item.path) || item.path);

        // Conditional update closes the race between the SELECT above and
        // this write (two admins approving at once): only one wins.
        const [updated] = await conn.query(
            'UPDATE pelanggaran SET status = ?, foto = ? WHERE id = ? AND status = ?',
            ['approved', finalEvidence[0] || null, pelanggaranId, 'pending']
        );
        if (updated.affectedRows === 0) {
            await conn.rollback();
            return res.status(404).json({ message: 'Pelanggaran not found or already processed' });
        }
        await replaceEvidence('pelanggaran', pelanggaranId, finalEvidence, conn.query);

        // Recompute the total from approved records (same formula as
        // syncIpt.js) never arithmetic, so double-approvals and drift
        // are impossible.
        await recomputeAndStoreIpt(pelanggaranData.user_id, {
            jenis: 'pelanggaran',
            keterangan: `Pelanggaran: ${pelanggaranData.jenis_pelanggaran}`,
            executor: conn.query,
            recordType: 'pelanggaran',
            recordId: pelanggaranId,
        });

        await conn.query(
            'INSERT INTO activity_logs (user_id, action, details) VALUES (?, ?, ?)',
            [req.user.id, 'APPROVE_PELANGGARAN', `Approved pelanggaran ID ${pelanggaranId}`]
        );

        await conn.commit();

        res.json({ message: 'Pelanggaran approved successfully' });
    } catch (error) {
        try { await conn.rollback(); } catch (_) {}
        console.error(error);
        res.status(500).json({ message: 'Server error' });
    } finally {
        conn.release();
    }
});

// Reject pelanggaran
router.put('/:id/reject', auth, superAdminOnly, async (req, res) => {
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        const { rejection_reason } = req.body;
        const pelanggaranId = req.params.id;

        const [rows] = await conn.query('SELECT id, user_id, foto, status, jenis_pelanggaran FROM pelanggaran WHERE id = ?', [pelanggaranId]);
        if (rows.length === 0) {
            await conn.rollback();
            return res.status(404).json({ message: 'Pelanggaran not found' });
        }
        const wasApproved = rows[0].status === 'approved';
        let rejectedEvidence = [];

        // Serialize concurrent mutations of this student, then reject.
        if (wasApproved) {
            await conn.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [rows[0].user_id]);
        }

        await conn.query('UPDATE pelanggaran SET status = ?, rejection_reason = ? WHERE id = ?', ['rejected', rejection_reason, pelanggaranId]);
        rejectedEvidence = (await listEvidence('pelanggaran', pelanggaranId, conn.query)).map((item) => item.path);
        await deleteEvidenceForRecord('pelanggaran', pelanggaranId, conn.query);

        // A rejected record stops counting: recompute WITHOUT a tombstone
        // row ('*_reject' is not in the ipt_history CHECK list), then remove
        // every history trace of this record like a delete does.
        if (wasApproved) {
            await recomputeAndStoreIpt(rows[0].user_id, {
                jenis: 'pelanggaran_reject',
                keterangan: `Reject Pelanggaran: ${rejection_reason || 'Tanpa alasan'}`,
                executor: conn.query,
                skipHistory: true,
            });
            await purgeRecordHistory(rows[0].user_id, 'pelanggaran', pelanggaranId, recordLifecycleKeterangans('pelanggaran', rows[0]), conn.query);
        }

        await conn.query(
            'INSERT INTO activity_logs (user_id, action, details) VALUES (?, ?, ?)',
            [req.user.id, 'REJECT_PELANGGARAN', `Rejected pelanggaran ID ${pelanggaranId}`]
        );

        await conn.commit();

        // Delete evidence files when no other row references them anymore.
        await deleteEvidenceFilesIfOrphan(rejectedEvidence, {
            exclude: { table: 'pelanggaran', id: pelanggaranId },
            folderHint: 'pelanggaran'
        });

        res.json({ message: 'Pelanggaran rejected' });
    } catch (error) {
        try { await conn.rollback(); } catch (_) {}
        console.error(error);
        res.status(500).json({ message: 'Server error' });
    } finally {
        conn.release();
    }
});

// Update pelanggaran
router.put('/:id', auth, withEvidenceUploadCleanup(upload.array('foto', EVIDENCE_MAX_FILES), 'pelanggaran'), async (req, res) => {
    try {
        const pelanggaranId = req.params.id;
        const { nama, nis, kelas, grha, keterangan, jenis_pelanggaran } = req.body;
        
        const [pelanggaran] = await db.query('SELECT * FROM pelanggaran WHERE id = ?', [pelanggaranId]);
        if (pelanggaran.length === 0) {
            return res.status(404).json({ message: 'Pelanggaran not found' });
        }

        const pelanggaranData = pelanggaran[0];
        const uploaded = uploadedPaths(req, 'pelanggaran');
        const removeIds = parseEvidenceIdList(req.body.remove_evidence_ids);
        await validateEvidenceSelection('pelanggaran', pelanggaranId, removeIds, uploaded.length);
        const moved = pelanggaranData.status === 'approved'
            ? moveEvidenceToApproved(uploaded, 'pelanggaran')
            : new Map();
        const newEvidence = uploaded.map((p) => moved.get(p) || p);

        // Recalculate points if jenis_pelanggaran changed
        const point_dikurangi = await calculatePelanggaranPoints(jenis_pelanggaran);

        const conn = await db.getConnection();
        try {
            await conn.beginTransaction();

            let finalEvidence = null;
            let removedEvidence = [];
            if (newEvidence.length > 0 || removeIds.length > 0) {
                const result = await updateEvidenceSelection('pelanggaran', pelanggaranId, {
                    removeIds,
                    newPaths: newEvidence
                }, conn.query);
                finalEvidence = result.finalPaths;
                removedEvidence = result.removedPaths;
            }
            const foto = finalEvidence ? (finalEvidence[0] || null) : pelanggaranData.foto;

            const [upd] = await conn.query(
                'UPDATE pelanggaran SET nama = ?, nis = ?, kelas = ?, grha = ?, keterangan = ?, foto = ?, jenis_pelanggaran = ?, point_dikurangi = ? WHERE id = ?',
                [nama, nis, kelas, grha, keterangan, foto, jenis_pelanggaran, point_dikurangi, pelanggaranId]
            );
            if (upd.affectedRows === 0) {
                await conn.rollback();
                return res.status(404).json({ message: 'Pelanggaran not found' });
            }

            // Approved records feed the total: recompute it (same formula as
            // syncIpt.js) so point edits and any pre-existing drift land
            // exactly. Pending records never touched IPT.
            if (pelanggaranData.status === 'approved') {
                await recomputeAndStoreIpt(pelanggaranData.user_id, {
                    jenis: 'pelanggaran_update',
                    keterangan: `Update Pelanggaran: ${jenis_pelanggaran}`,
                    executor: conn.query,
                    recordType: 'pelanggaran',
                    recordId: pelanggaranId,
                });
            }

            // Log activity
            await conn.query(
                'INSERT INTO activity_logs (user_id, action, details) VALUES (?, ?, ?)',
                [req.user.id, 'UPDATE_PELANGGARAN', `Updated pelanggaran ID ${pelanggaranId}`]
            );

            await conn.commit();
            await deleteEvidenceFilesIfOrphan(removedEvidence, { folderHint: 'pelanggaran' });
        } catch (error) {
            try { await conn.rollback(); } catch (_) {}
            throw error;
        } finally {
            conn.release();
        }

        res.json({ message: 'Pelanggaran updated successfully' });
    } catch (error) {
        console.error(error);
        res.status(error.statusCode || 500).json({ message: error.message || 'Server error' });
    }
});

// Delete pelanggaran (superadmin or staff with pelanggaran approval scope)
router.delete('/:id', auth, approverForScope('pelanggaran'), async (req, res) => {
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        const pelanggaranId = req.params.id;

        const [pelanggaran] = await conn.query('SELECT * FROM pelanggaran WHERE id = ?', [pelanggaranId]);
        if (pelanggaran.length === 0) {
            await conn.rollback();
            return res.status(404).json({ message: 'Pelanggaran not found' });
        }

        const pelanggaranData = pelanggaran[0];
        const wasApproved = pelanggaranData.status === 'approved';

        // Serialize concurrent mutations of this student, then remove the row.
        if (wasApproved) {
            await conn.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [pelanggaranData.user_id]);
        }
        const evidencePaths = (await listEvidence('pelanggaran', pelanggaranId, conn.query)).map((item) => item.path);
        await conn.query('DELETE FROM pelanggaran WHERE id = ?', [pelanggaranId]);
        await deleteEvidenceForRecord('pelanggaran', pelanggaranId, conn.query);

        // Approved violations contributed to the total: recompute it from the
        // remaining approved records (same formula as syncIpt.js) removing
        // a violation raises the total back and any pre-existing drift is
        // healed as well. Pending/rejected records never touched IPT.
        if (wasApproved) {
            // Recompute WITHOUT a tombstone row, then remove every history
            // trace of this record so it stops showing in history views.
            await recomputeAndStoreIpt(pelanggaranData.user_id, {
                jenis: 'pelanggaran_delete',
                keterangan: `Delete Pelanggaran: ${pelanggaranData.jenis_pelanggaran}`,
                executor: conn.query,
                skipHistory: true,
            });
            await purgeRecordHistory(pelanggaranData.user_id, 'pelanggaran', pelanggaranId, recordLifecycleKeterangans('pelanggaran', pelanggaranData), conn.query);
        }

        // Log activity
        await conn.query(
            'INSERT INTO activity_logs (user_id, action, details) VALUES (?, ?, ?)',
            [req.user.id, 'DELETE_PELANGGARAN', `Deleted pelanggaran ID ${pelanggaranId}`]
        );

        await conn.commit();

        // Delete evidence files when no other row references them anymore.
        await deleteEvidenceFilesIfOrphan(evidencePaths, { folderHint: 'pelanggaran' });

        res.json({ message: 'Pelanggaran deleted successfully' });
    } catch (error) {
        try { await conn.rollback(); } catch (_) {}
        console.error(error);
        res.status(500).json({ message: 'Server error' });
    } finally {
        conn.release();
    }
});

module.exports = router;
