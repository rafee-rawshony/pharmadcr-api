import express from 'express';
import { authenticateToken } from '../middleware/authMiddleware.js';
import {
  handleCreateVisit,
  handleListVisits,
  prescriptionPhotoUpload,
} from '../utils/visitHelpers.js';

const router = express.Router();

router.get('/', authenticateToken, handleListVisits);
router.post('/', authenticateToken, prescriptionPhotoUpload, handleCreateVisit);

export default router;
