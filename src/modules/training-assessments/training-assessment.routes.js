import express from 'express';
import {
    completeTrainingAssessment,
    createTrainingAssessmentCorrection,
    createTrainingAssessmentDraft,
    deleteTrainingAssessmentDraft,
    getTrainingAssessmentById,
    listTrainingAssessments,
    updateTrainingAssessmentDraft,
} from './training-assessment.controller.js';
import {
    validateCompleteTrainingAssessment,
    validateCreateTrainingAssessment,
    validateCreateTrainingAssessmentCorrection,
    validateTrainingAssessmentListParams,
    validateTrainingAssessmentParams,
    validateUpdateTrainingAssessment,
} from './training-assessment.validator.js';
import { validate, validateParams } from '../../middlewares/validate.js';

/** Nested under /clients/:id/training-assessments — mergeParams for :id */
const router = express.Router({ mergeParams: true });

router
    .route('/')
    .get(validateParams(validateTrainingAssessmentListParams), listTrainingAssessments)
    .post(
        validateParams(validateTrainingAssessmentListParams),
        validate(validateCreateTrainingAssessment),
        createTrainingAssessmentDraft
    );

router.post(
    '/:assessmentId/complete',
    validateParams(validateTrainingAssessmentParams),
    validate(validateCompleteTrainingAssessment),
    completeTrainingAssessment
);

router.post(
    '/:assessmentId/corrections',
    validateParams(validateTrainingAssessmentParams),
    validate(validateCreateTrainingAssessmentCorrection),
    createTrainingAssessmentCorrection
);

router
    .route('/:assessmentId')
    .get(validateParams(validateTrainingAssessmentParams), getTrainingAssessmentById)
    .patch(
        validateParams(validateTrainingAssessmentParams),
        validate(validateUpdateTrainingAssessment),
        updateTrainingAssessmentDraft
    )
    .delete(
        validateParams(validateTrainingAssessmentParams),
        deleteTrainingAssessmentDraft
    );

export default router;
