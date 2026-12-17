import express from 'express';
import {
    getWorkoutPlans,
    getWorkoutPlanSummary,
    getWorkoutPlanById,
    createWorkoutPlan,
    updateWorkoutPlan,
    finalizeWorkoutPlan,
    archiveWorkoutPlan,
    cloneWorkoutPlan,
    createAssignments,
    getAssignments,
    cancelWorkoutAssignment,
} from './workout-plan.controller.js';
import {
    validateCreateWorkoutPlanBody,
    validateCreateAssignment,
    validateCancelWorkoutAssignment,
    validateCloneWorkoutPlan,
} from './workout-plan.validator.js';
import { validate } from '../../middlewares/validate.js';
import { protect, authorize } from '../../middlewares/auth.middleware.js';

const router = express.Router();

/**
 * Workout Plan Routes
 * All routes require authentication and trainer/admin role
 */

router.use(protect);
router.use(authorize('trainer', 'admin'));

router.get('/summary', getWorkoutPlanSummary);

router.route('/').get(getWorkoutPlans).post(validateCreateWorkoutPlanBody, createWorkoutPlan);

router
    .route('/:id/assignments')
    .get(getAssignments)
    .post(validate(validateCreateAssignment), createAssignments);

router
    .route('/:id/assignments/:assignmentId')
    .patch(validate(validateCancelWorkoutAssignment), cancelWorkoutAssignment);

router.route('/:id/clone').post(validate(validateCloneWorkoutPlan), cloneWorkoutPlan);

router.route('/:id/finalize').post(finalizeWorkoutPlan);

router
    .route('/:id')
    .get(getWorkoutPlanById)
    .patch(updateWorkoutPlan)
    .delete(archiveWorkoutPlan);

export default router;
