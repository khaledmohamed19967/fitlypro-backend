import express from 'express';
import {
    completeClientAssessment,
    createClientAssessmentCorrection,
    createClientAssessmentDraft,
    deleteClientAssessmentDraft,
    getClientAssessmentById,
    listClientAssessments,
    updateClientAssessmentDraft,
} from './client-assessment.controller.js';
import {
    validateClientAssessmentListParams,
    validateClientAssessmentParams,
    validateCompleteClientAssessment,
    validateCreateClientAssessment,
    validateCreateClientAssessmentCorrection,
    validateUpdateClientAssessment,
} from './client-assessment.validator.js';
import { validate, validateParams } from '../../middlewares/validate.js';

/** Nested under /clients/:id/assessments — mergeParams for :id */
const router = express.Router({ mergeParams: true });

router
    .route('/')
    .get(validateParams(validateClientAssessmentListParams), listClientAssessments)
    .post(
        validateParams(validateClientAssessmentListParams),
        validate(validateCreateClientAssessment),
        createClientAssessmentDraft
    );

router.post(
    '/:assessmentId/complete',
    validateParams(validateClientAssessmentParams),
    validate(validateCompleteClientAssessment),
    completeClientAssessment
);

router.post(
    '/:assessmentId/corrections',
    validateParams(validateClientAssessmentParams),
    validate(validateCreateClientAssessmentCorrection),
    createClientAssessmentCorrection
);

router
    .route('/:assessmentId')
    .get(validateParams(validateClientAssessmentParams), getClientAssessmentById)
    .patch(
        validateParams(validateClientAssessmentParams),
        validate(validateUpdateClientAssessment),
        updateClientAssessmentDraft
    )
    .delete(
        validateParams(validateClientAssessmentParams),
        deleteClientAssessmentDraft
    );

export default router;
