// adoption: none, a distribution has no name, so there is never someone else's to find: it finds only its own, by the CallerReference made from its path
// ownership: CallerReference, monk-<hash of the entity's path>-<n>, and the monk.io/owner tag it is created with
import { AWSCloudFrontEntity, AWSCloudFrontDefinition, AWSCloudFrontState } from "./cloudfront-base.ts";
import { action, Args } from "monkec/base";
import cli from "cli";
import aws from "cloud/aws";
import crypto from "crypto";
import {
    validateDistributionConfig,
    buildDistributionConfig,
    formatDistributionState,
} from "./common.ts";
import { cloudFrontErrorCode, cloudFrontSend, invalidationBatchXml, malformed, parsePaths, xmlBlocks, xmlText } from "./cloudfront-api.ts";
import { retry, isRetryable, OWNER_TAG } from "monkec/resilience";

/**
 * Definition interface for AWS CloudFront Distribution entity.
 * Inherits all CloudFront definition properties.
 * @interface CloudFrontDistributionDefinition
 */
export interface CloudFrontDistributionDefinition extends AWSCloudFrontDefinition {
}

/**
 * State interface for AWS CloudFront Distribution entity.
 * Contains runtime information about the created distribution.
 * Inherits all CloudFront state properties.
 * @interface CloudFrontDistributionState
 */
export interface CloudFrontDistributionState extends AWSCloudFrontState {
}

/**
 * @description AWS CloudFront Distribution entity.
 * Creates and manages Amazon CloudFront CDN distributions for global content delivery.
 * Supports S3 origins, custom origins, SSL/TLS certificates, and cache behaviors.
 * Its CallerReference is made from the entity's path (unless caller_reference
 * is set), so a create whose answer was lost finds the distribution it made
 * rather than making a second one; it is created with the definition's tags
 * and the monk.io/owner tag.
 *
 * ## Secrets
 * - Reads: none (authenticated via AWS provider)
 * - Writes: none
 * 
 * ## State Fields for Composition
 * - `state.distribution_id` - Distribution ID for management operations
 * - `state.domain_name` - CloudFront domain (e.g., d1234.cloudfront.net)
 * - `state.distribution_arn` - Distribution ARN for IAM policies
 * - `state.distribution_status` - Deployment status (Deployed, InProgress)
 * 
 * ## Composing with Other Entities
 * Works with:
 * - `aws-s3/bucket` - S3 bucket as origin for static content
 * - `aws-lambda/function` - Lambda@Edge for request/response customization
 */
export class CloudFrontDistribution extends AWSCloudFrontEntity<CloudFrontDistributionDefinition, CloudFrontDistributionState> {
    
    // CloudFront distributions take 15-20 minutes to deploy, so we need longer polling
    static readiness = {
        period: 30,        // Check every 30 seconds
        initialDelay: 30,  // Wait 30 seconds before first check
        attempts: 40       // Up to 20 minutes of checking (40 * 30 seconds)
    };
    
    protected getDistributionId(): string {
        return this.state.distribution_id || '';
    }

    private extractArrayFromIndexedFields(obj: any, fieldName: string): any[] {
        // First check if the field is already a direct array
        if (obj[fieldName] && Array.isArray(obj[fieldName])) {
            return obj[fieldName];
        }
        
        // Otherwise, extract from indexed notation (field!0, field!1, etc.)
        const result: any[] = [];
        let index = 0;
        
        while (obj[`${fieldName}!${index}`] !== undefined) {
            let item = obj[`${fieldName}!${index}`];
            
            // For each extracted item, recursively process any nested indexed fields
            item = this.processNestedIndexedFields(item);
            
            result.push(item);
            index++;
        }
        
        // Filter out null/undefined values to prevent API errors
        return result.filter(item => item != null);
    }

    private processNestedIndexedFields(obj: any): any {
        if (!obj || typeof obj !== 'object') {
            return obj;
        }
        
        const processedObj = { ...obj };
        
        // Look for nested indexed fields and convert them to arrays
        const indexedFields = new Set<string>();
        
        // Find all indexed field patterns in the object
        for (const key in processedObj) {
            const match = key.match(/^(.+)!(\d+)$/);
            if (match) {
                const [, fieldName] = match;
                indexedFields.add(fieldName);
            }
        }
        
        // Process each indexed field found
        for (const fieldName of indexedFields) {
            const extractedArray = this.extractArrayFromIndexedFields(processedObj, fieldName);
            
            // Remove the indexed entries and add the array
            let index = 0;
            while (processedObj[`${fieldName}!${index}`] !== undefined) {
                delete processedObj[`${fieldName}!${index}`];
                index++;
            }
            
            if (extractedArray.length > 0) {
                processedObj[fieldName] = extractedArray;
            }
        }
        
        return processedObj;
    }

    override create(): void {
        // Process the definition to extract arrays from indexed fields
        const processedDefinition = this.processNestedIndexedFields(this.definition);
        
        // Validate the distribution configuration
        const validationErrors = validateDistributionConfig(processedDefinition);
        if (validationErrors.length > 0) {
            throw new Error(`Invalid distribution configuration: ${validationErrors.join(', ')}`);
        }

        try {
            const response = this.createOwn(processedDefinition);

            if (!response || !response.Distribution) {
                throw new Error('Invalid response: No Distribution object returned');
            }

            // Ensure we have a valid distribution response before formatting state
            if (!response || !response.Distribution) {
                throw new Error(`Invalid CloudFront API response - no Distribution object found. Response: ${JSON.stringify(response, null, 2)}`);
            }

            // Store essential state
            const state = formatDistributionState(response.Distribution, response.ETag, false);
            Object.assign(this.state, state);
            
            // Trigger an immediate readiness check to ensure the readiness system is properly initialized
            this.checkReadiness();
        } catch (error) {
            throw new Error(`Failed to create CloudFront distribution: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
    }

    override start(): void {
        // For CloudFront distributions, start means the entity is started
        // Readiness checking is handled automatically by Monk's readiness system
    }

    override stop(): void {
        // For CloudFront distributions, there's no specific stop operation
        // The distribution remains available until deleted
    }

    override update(): void {
        if (!this.state.distribution_id) {
            throw new Error('Distribution ID not available for update');
        }

        // Process the definition to extract arrays from indexed fields
        const processedDefinition = this.processNestedIndexedFields(this.definition);
        const validationErrors = validateDistributionConfig(processedDefinition);
        if (validationErrors.length > 0) {
            throw new Error(`Invalid distribution configuration: ${validationErrors.join(', ')}`);
        }

        try {
            // UpdateDistribution needs the current ETag and the CallerReference
            // the distribution was created with.
            const current = this.getDistributionConfigForUpdate(this.state.distribution_id);
            const callerReference = current.DistributionConfig?.CallerReference || processedDefinition.caller_reference;
            const etag = current.ETag || this.state.etag;
            if (!etag) {
                throw new Error('ETag not available for update - cannot update without current ETag');
            }

            // Build updated distribution configuration
            const distributionConfig = buildDistributionConfig({
                ...processedDefinition,
                caller_reference: callerReference
            });

            const response = this.updateDistribution(
                this.state.distribution_id,
                { DistributionConfig: distributionConfig },
                etag
            );

            // Update state with new information
            const updatedState = formatDistributionState(response.Distribution, response.ETag, this.state.existing);
            Object.assign(this.state, updatedState);
        } catch (error) {
            throw new Error(`Failed to update CloudFront distribution: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
    }

    override delete(): void {
        if (!this.state.distribution_id) {
            return;
        }

        // Only delete distributions we created, not pre-existing ones
        if (this.state.existing) {
            // Just reset tracking
            this.state.distribution_id = undefined;
            this.state.etag = undefined;
            return;
        }

        try {
            // Step 1: Get current distribution status
            const currentDistribution = this.checkDistributionExists(this.state.distribution_id);
            if (!currentDistribution) {
// Debug removed Distribution ${this.state.distribution_id} not found, considering it already deleted`);
                this.clearState();
                return;
            }

            // Update state with latest info
// Debug removed Updating state with latest distribution information`);
            const formattedState = formatDistributionState(currentDistribution.Distribution, currentDistribution.ETag, this.state.existing);
            Object.assign(this.state, formattedState);

            const isEnabled = this.state.distribution_config_enabled;
            const currentStatus = currentDistribution.Distribution?.Status;
            
// Debug removed Current distribution status: Enabled=${isEnabled}, Status=${currentStatus}`);

            // Step 2: Auto-disable if enabled
            if (isEnabled) {
// Debug removed Distribution is enabled, automatically disabling...`);
                this.performDisable(currentDistribution);
                
                // Step 3: Wait for deployment after disable
// Debug removed Waiting for distribution to reach 'Deployed' status after disable...`);
                this.waitForDeployment();
            } else {
                // If already disabled, still check if it's deployed
                if (currentStatus !== 'Deployed') {
// Debug removed Distribution is disabled but status is '${currentStatus}', waiting for deployment...`);
                    this.waitForDeployment();
                }
            }

            // Step 4: Perform final deletion
// Debug removed Distribution is disabled and deployed, proceeding with deletion`);
            
            // Get fresh distribution info for final deletion
            const finalDistribution = this.checkDistributionExists(this.state.distribution_id);
            if (!finalDistribution) {
// Debug removed Distribution disappeared during process, considering deleted`);
                this.clearState();
                return;
            }

// Debug removed Deleting distribution with ETag: ${finalDistribution.ETag}`);
            try {
                this.deleteDistribution(this.state.distribution_id, finalDistribution.ETag);
            } catch (error) {
                // Gone already: an earlier delete went through and its answer was lost.
                if ((error as any)?.status !== 404) {
                    throw error;
                }
            }
            
            cli.output(`✅ CloudFront distribution deleted successfully`);
            
            // Clear state
            this.clearState();
            
        } catch (error) {
// Debug removed Delete distribution error:`, error);
            throw new Error(`Failed to delete CloudFront distribution: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
    }

    private performDisable(_currentDistribution: any): void {
        try {
// Debug removed Using raw XML passthrough approach for disable`);
            
            // AWS-documented workflow: GetDistributionConfig -> modify Enabled -> UpdateDistribution
            if (!this.state.distribution_id) {
                throw new Error('No distribution ID available for disable operation');
            }
            const configResponse = this.getDistributionConfigForUpdate(this.state.distribution_id);
            if (!configResponse.ETag) {
                throw new Error('No ETag returned from GetDistributionConfig');
            }
            
// Debug removed GetDistributionConfig successful, ETag: ${configResponse.ETag}`);
            
            // Use raw XML passthrough approach - modify only Enabled field in AWS XML
            if (!configResponse.RawDistributionConfigXML) {
                throw new Error('No raw DistributionConfig XML available for passthrough approach');
            }
            
// Debug removed Original XML length: ${configResponse.RawDistributionConfigXML.length}`);
            
            // Modify only the Enabled field in the raw XML
            const modifiedXml = configResponse.RawDistributionConfigXML.replace(
                /<PriceClass>[^<]*<\/PriceClass>\s*<Enabled>true<\/Enabled>/,
                (match: string) => match.replace('<Enabled>true</Enabled>', '<Enabled>false</Enabled>')
            );
            
// Debug removed Modified XML - Enabled changed to false`);
// Debug removed Calling UpdateDistribution with raw modified XML`);
            
            const disableResponse = this.updateDistributionWithRawXML(
                this.state.distribution_id, // Already checked above
                modifiedXml,
                configResponse.ETag
            );

            // Update ETag for subsequent operations
            this.state.etag = disableResponse.ETag;
            this.state.distribution_config_enabled = false;
            
            cli.output(`✅ Distribution disable initiated successfully`);
            
        } catch (error) {
            const errorMsg = `Failed to disable distribution: ${error instanceof Error ? error.message : 'Unknown error'}`;
            cli.output(`❌ ${errorMsg}`);
            cli.output(`📋 Manual workflow recommended:`);
            cli.output(`   1. Go to AWS Console: https://console.aws.amazon.com/cloudfront/v3/home#/distributions/${this.state.distribution_id}`);
            cli.output(`   2. Click "Disable" button`);
            cli.output(`   3. Wait for deployment to complete`);
            cli.output(`   4. Run: monk delete --force your-distribution`);
            throw new Error(errorMsg);
        }
    }

    private waitForDeployment(): void {
// Debug removed Waiting for CloudFront distribution to reach 'Deployed' status...`);
// Debug removed This typically takes 15-20 minutes for CloudFront distributions`);
        
        const maxAttempts = 60; // 60 attempts with 30s intervals = 30 minutes max
        const intervalSeconds = 30;
        let attempts = 0;
        
        while (attempts < maxAttempts) {
            attempts++;
// Debug removed Deployment check attempt ${attempts}/${maxAttempts}...`);
            
            try {
                if (!this.state.distribution_id) {
                    throw new Error('No distribution ID available during deployment wait');
                }
                const currentDistribution = this.checkDistributionExists(this.state.distribution_id);
                if (!currentDistribution) {
                    throw new Error('Distribution not found during deployment wait');
                }
                
                const status = currentDistribution.Distribution?.Status;
                
                if (status === 'Deployed') {
                    cli.output(`✅ Distribution has reached 'Deployed' status`);
                    // Update our state with latest info
                    const formattedState = formatDistributionState(currentDistribution.Distribution, currentDistribution.ETag, this.state.existing);
                    Object.assign(this.state, formattedState);
                    return;
                }
                
                if (attempts < maxAttempts) {
// Debug removed Status is '${status}', waiting ${intervalSeconds}s before next check...`);
                    sleep(intervalSeconds * 1000);
                }

            } catch (error) {
// Debug removed Error during deployment wait:`, error);
                if (attempts < maxAttempts) {
// Debug removed Retrying in ${intervalSeconds}s...`);
                    sleep(intervalSeconds * 1000);
                } else {
                    throw error;
                }
            }
        }
        
        throw new Error(`Distribution did not reach 'Deployed' status within ${maxAttempts * intervalSeconds / 60} minutes. Please wait longer and try deletion again.`);
    }

    override checkReadiness(): boolean {
        if (!this.state.distribution_id) {
// Debug removed No distribution ID found for readiness check`);
            return false;
        }

// Debug removed Checking readiness for distribution: ${this.state.distribution_id}`);

        try {
            const response = this.checkDistributionExists(this.state.distribution_id);
            if (!response) {
// Debug removed Distribution not found: ${this.state.distribution_id}`);
                return false;
            }

// Debug removed API response distribution object: ${JSON.stringify(response.Distribution, null, 2)}`);
// Debug removed Current state before update: ${JSON.stringify(this.state, null, 2)}`);

            // Update state from current information
            const updatedState = formatDistributionState(response.Distribution, response.ETag, this.state.existing);
// Debug removed Updated state to apply: ${JSON.stringify(updatedState, null, 2)}`);
            
            Object.assign(this.state, updatedState);
// Debug removed Current state after update: ${JSON.stringify(this.state, null, 2)}`);

            const isReady = this.state.distribution_status === 'Deployed';
// Debug removed Distribution status: ${this.state.distribution_status}, ready: ${isReady}`);
            
            return isReady;
        } catch (error) {
// Debug removed Readiness check error: ${error instanceof Error ? error.message : 'Unknown error'}`);
            return false;
        }
    }

    checkLiveness(): boolean { return this.checkReadiness(); }

    

    // Custom actions

    /**
     * Waits until the distribution's changes are deployed, e.g. in a pipeline
     * after an update. Args: timeout_minutes (default 25), checked every 30s.
     */
    @action("wait-deployed")
    waitDeployed(args?: Args): void {
        if (!this.state.distribution_id) {
            throw new Error('Distribution not created yet');
        }
        const minutes = Number(args?.timeout_minutes ?? 25) || 25;
        const deadline = Date.now() + minutes * 60 * 1000;
        for (;;) {
            const current = this.checkDistributionExists(this.state.distribution_id);
            if (!current) {
                throw new Error(`Distribution ${this.state.distribution_id} not found`);
            }
            Object.assign(this.state, formatDistributionState(current.Distribution, current.ETag, this.state.existing));
            if (this.state.distribution_status === 'Deployed') {
                cli.output(`Distribution ${this.state.distribution_id} is deployed (${this.state.domain_name})`);
                return;
            }
            if (Date.now() + 30000 > deadline) {
                throw new Error(`Distribution ${this.state.distribution_id} is still ${this.state.distribution_status} after ${minutes} minutes`);
            }
            sleep(30000);
        }
    }

    @action("get-distribution-info")
    getDistributionInfo(_args?: Args): void {
        if (!this.state.distribution_id) {
            cli.output('Distribution not created yet');
            throw new Error('Distribution not created yet');
        }

        try {
            const response = this.checkDistributionExists(this.state.distribution_id);
            if (!response) {
                cli.output(`Distribution ${this.state.distribution_id} not found`);
                throw new Error(`Distribution ${this.state.distribution_id} not found`);
            }

            const distributionInfo = {
                distribution_id: this.state.distribution_id,
                domain_name: this.state.domain_name,
                status: this.state.distribution_status,
                arn: this.state.distribution_arn,
                last_modified: this.state.last_modified_time,
                in_progress_invalidations: this.state.in_progress_invalidation_batches,
                etag: this.state.etag
            };

            cli.output('=== CloudFront Distribution Information ===');
            cli.output(JSON.stringify(distributionInfo, null, 2));
        } catch (error) {
            const errorMsg = `Failed to get distribution info: ${error instanceof Error ? error.message : 'Unknown error'}`;
            cli.output(errorMsg);
            throw new Error(errorMsg);
        }
    }

    /**
     * Parse complete DistributionConfig from GetDistribution XML response
     * This rebuilds the config using the same structure as CreateDistribution
     */
    @action("get-distribution-config")
    getDistributionConfig(_args?: Args): void {
        if (!this.state.distribution_id) {
            cli.output('Distribution not created yet');
            throw new Error('Distribution not created yet');
        }

        try {
            const response = this.checkDistributionExists(this.state.distribution_id);
            if (!response) {
                cli.output(`Distribution ${this.state.distribution_id} not found`);
                throw new Error(`Distribution ${this.state.distribution_id} not found`);
            }

            cli.output('=== CloudFront Distribution Configuration ===');
            cli.output(JSON.stringify(response.Distribution?.DistributionConfig, null, 2));
        } catch (error) {
            const errorMsg = `Failed to get distribution config: ${error instanceof Error ? error.message : 'Unknown error'}`;
            cli.output(errorMsg);
            throw new Error(errorMsg);
        }
    }


    /**
     * Invalidates cached paths, e.g. after uploading a new build of a site.
     * Args: paths (comma-separated, default "/*"), caller_reference (optional).
     */
    @action("invalidate")
    invalidate(args?: Args): void {
        this.runInvalidation(args);
    }

    @action("create-invalidation")
    createInvalidation(args?: Args): void {
        this.runInvalidation(args);
    }

    private runInvalidation(args?: Args): void {
        if (!this.state.distribution_id) {
            cli.output('Distribution not created yet');
            throw new Error('Distribution not created yet');
        }

        const paths = parsePaths(args?.paths);
        const callerReference = (args?.caller_reference as string) || `monk-invalidation-${Date.now()}`;

        cli.output(`Creating invalidation for distribution ${this.state.distribution_id}`);
        cli.output(`Paths: ${paths.join(', ')}`);
        const invalidationResponse = this.createDistributionInvalidation(
            this.state.distribution_id,
            paths,
            callerReference
        );
        cli.output(`Invalidation created: invalidation_id=${invalidationResponse.id} status=${invalidationResponse.status}`);
        cli.output(JSON.stringify(invalidationResponse, null, 2));
    }

    @action("list-invalidations")
    listInvalidations(_args?: Args): void {
        if (!this.state.distribution_id) {
            cli.output('Distribution not created yet');
            throw new Error('Distribution not created yet');
        }

        try {
            const invalidations = this.listDistributionInvalidations(this.state.distribution_id);
            
            cli.output('=== Distribution Invalidations ===');
            cli.output(JSON.stringify(invalidations, null, 2));
        } catch (error) {
            const errorMsg = `Failed to list invalidations: ${error instanceof Error ? error.message : 'Unknown error'}`;
            cli.output(errorMsg);
            throw new Error(errorMsg);
        }
    }

    // Implementation of abstract methods from base class

    protected checkDistributionExists(distributionId: string): any {
        let response: any;
        try {
            response = this.makeCloudFrontRequest('GetDistribution', { Id: distributionId });
        } catch (error) {
            if ((error as any)?.status === 404) {
                return null;
            }
            throw error;
        }
        if (!response || !response.Distribution || !response.Distribution.Id) {
            throw new Error(`GetDistribution ${distributionId}: the answer holds no distribution`);
        }
        return response;
    }

    /** The prefix of the CallerReferences this entity creates with; the n-th try uses prefix + n. */
    private referencePrefix(): string {
        return `monk-${crypto.sha256(this.path || "distribution").slice(0, 24)}-`;
    }

    /**
     * Creates the distribution with this entity's CallerReference, tagged
     * with the definition's tags and the owner tag. CloudFront refuses a
     * CallerReference it has seen (DistributionAlreadyExists): then the
     * distribution that has it, if there still is one, is this entity's, made
     * by a create whose answer was lost; otherwise the reference belonged to
     * a distribution deleted since, and the next one is tried.
     */
    private createOwn(definition: any): any {
        const given = definition.caller_reference as string | undefined;
        const tags: Record<string, string> = { ...flatTags(definition.tags), [OWNER_TAG]: this.path };
        for (let n = 0; n < 20; n++) {
            const ref = given || `${this.referencePrefix()}${n}`;
            try {
                return this.createDistribution({
                    DistributionConfig: buildDistributionConfig({ ...definition, caller_reference: ref }),
                    Tags: tags,
                });
            } catch (err) {
                if (cloudFrontErrorCode(err) !== 'DistributionAlreadyExists') throw err;
                const own = this.findByReference(ref, definition.comment || '');
                if (own) {
                    cli.output(`Distribution ${own.Distribution.Id} was made by an earlier create of this entity; using it`);
                    return own;
                }
                if (given) throw new Error(`caller_reference ${given} was used by a distribution that is gone; set another one, or leave it out`);
            }
        }
        throw new Error(`No free CallerReference for a distribution under ${this.referencePrefix()}`);
    }

    /** The distribution whose CallerReference is ref (looking at those with this comment), with its ETag; null if there is none. */
    private findByReference(ref: string, comment: string): any | null {
        let marker = '';
        for (let page = 0; page < 100; page++) {
            const path = `/distribution?MaxItems=100${marker ? `&Marker=${encodeURIComponent(marker)}` : ''}`;
            const answer = cloudFrontSend('listing distributions', 'GET', path);
            if (!/<DistributionList[\s>]/.test(answer.body)) malformed('no DistributionList in the answer', 'GET', path, answer);
            for (const item of xmlBlocks(answer.body, 'DistributionSummary')) {
                const id = xmlText(item, 'Id');
                if (!id || (xmlText(item, 'Comment') ?? '') !== comment) continue;
                const config = this.getDistributionConfigForUpdate(id);
                if (config.DistributionConfig?.CallerReference !== ref) continue;
                return this.checkDistributionExists(id);
            }
            if (xmlText(answer.body, 'IsTruncated') !== 'true') return null;
            marker = xmlText(answer.body, 'NextMarker') ?? '';
            if (!marker) return null;
        }
        return null;
    }

    protected createDistribution(params: any): any {
        // CloudFront answers a create sent again with the same CallerReference
        // and config with the distribution it already made, so retrying a
        // create whose answer was lost doesn't make a second distribution.
        return retry(() => {
            const response = this.makeCloudFrontRequest('CreateDistribution', params);
            if (!response || !response.Distribution || !response.Distribution.Id) {
                const err: any = new Error('CreateDistribution: the answer holds no distribution');
                err.kind = 'malformed';
                err.status = 201;
                err.method = 'POST';
                err.url = '';
                err.body = '';
                err.headers = {};
                throw err;
            }
            return response;
        }, {
            when: (e) => isRetryable(e, 'PUT'),
            what: 'creating CloudFront distribution',
            budgetMs: 30000
        });
    }

    protected updateDistribution(distributionId: string, params: any, etag: string): any {
        const response = this.makeCloudFrontRequest('UpdateDistribution', {
            Id: distributionId,
            IfMatch: etag,
            ...params
        });
        if (!response || !response.Distribution || !response.Distribution.Id) {
            throw new Error(`UpdateDistribution ${distributionId}: the answer holds no distribution`);
        }
        return response;
    }

    protected updateDistributionWithRawXML(distributionId: string, rawXml: string, etag: string): any {
        const url = `https://cloudfront.amazonaws.com/2020-05-31/distribution/${distributionId}/config`;
        
// Debug removed UpdateDistribution with raw XML to: ${url}`);
// Debug removed ETag: ${etag}`);
// Debug removed Raw XML body:`, rawXml);
        
        const response = aws.put(url, {
            service: 'cloudfront',
            region: 'us-east-1',
            headers: {
                'Content-Type': 'application/xml',
                'If-Match': etag
            },
            body: rawXml
        });
        
// Debug removed UpdateDistribution response status: ${response.statusCode}`);
// Debug removed UpdateDistribution response headers:`, JSON.stringify(response.headers, null, 2));
        
        if (response.statusCode >= 400) {
            const error = this.parseCloudFrontResponse(response.body);
            throw new Error(`AWS CloudFront API error: ${response.statusCode} - ${error.Error?.Message} (${error.Error?.Code})`);
        }
        
        return this.parseCloudFrontResponse(response.body, response.headers);
    }

    protected deleteDistribution(distributionId: string, etag: string): any {
        return this.makeCloudFrontRequest('DeleteDistribution', {
            Id: distributionId,
            IfMatch: etag
        });
    }

    // Additional helper methods for custom actions

    private createDistributionInvalidation(distributionId: string, paths: string[], callerReference: string): any {
        // CloudFront answers a repeated CallerReference with the invalidation
        // it already made, so sending it again is safe.
        const answer = cloudFrontSend(
            `invalidating ${paths.join(', ')} on distribution ${distributionId}`,
            'POST',
            `/distribution/${encodeURIComponent(distributionId)}/invalidation`,
            invalidationBatchXml(paths, callerReference),
            undefined,
            true
        );
        return this.parseInvalidationResponse(answer.body);
    }

    private listDistributionInvalidations(distributionId: string): any {
        const url = `https://cloudfront.amazonaws.com/2020-05-31/distribution/${distributionId}/invalidation`;
        
// Debug removed Listing invalidations for distribution: ${distributionId}`);
        
        const response = aws.get(url, {
            service: 'cloudfront',
            region: 'us-east-1'
        });

// Debug removed List invalidations response:`, response.statusCode, response.body);

        if (response.statusCode >= 400) {
            this.handleCloudFrontError(response, 'ListInvalidations');
        }

        return this.parseInvalidationListResponse(response.body);
    }

    private parseInvalidationResponse(xmlBody: string): any {
        const result: any = {};
        
        const invalidationMatch = /<Invalidation[^>]*>([\s\S]*?)<\/Invalidation>/.exec(xmlBody);
        if (invalidationMatch) {
            const invalidationXml = invalidationMatch[1];
            
            const idMatch = /<Id>(.*?)<\/Id>/.exec(invalidationXml);
            if (idMatch) {
                result.id = idMatch[1];
            }
            
            const statusMatch = /<Status>(.*?)<\/Status>/.exec(invalidationXml);
            if (statusMatch) {
                result.status = statusMatch[1];
            }
            
            const createTimeMatch = /<CreateTime>(.*?)<\/CreateTime>/.exec(invalidationXml);
            if (createTimeMatch) {
                result.create_time = createTimeMatch[1];
            }
        }
        
        return result;
    }

    private parseInvalidationListResponse(xmlBody: string): any {
        const result: any = { invalidations: [] };
        
        const invalidationListMatch = /<InvalidationList>([\s\S]*?)<\/InvalidationList>/.exec(xmlBody);
        if (invalidationListMatch) {
            const listXml = invalidationListMatch[1];
            
            const invalidationMatches = listXml.match(/<InvalidationSummary>[\s\S]*?<\/InvalidationSummary>/g);
            if (invalidationMatches) {
                result.invalidations = invalidationMatches.map(invalidationXml => {
                    const invalidation: any = {};
                    
                    const idMatch = /<Id>(.*?)<\/Id>/.exec(invalidationXml);
                    if (idMatch) {
                        invalidation.id = idMatch[1];
                    }
                    
                    const statusMatch = /<Status>(.*?)<\/Status>/.exec(invalidationXml);
                    if (statusMatch) {
                        invalidation.status = statusMatch[1];
                    }
                    
                    const createTimeMatch = /<CreateTime>(.*?)<\/CreateTime>/.exec(invalidationXml);
                    if (createTimeMatch) {
                        invalidation.create_time = createTimeMatch[1];
                    }
                    
                    return invalidation;
                });
            }
        }
        
        return result;
    }

    private clearState(): void {
        this.state.distribution_id = undefined;
        this.state.distribution_arn = undefined;
        this.state.distribution_status = undefined;
        this.state.domain_name = undefined;
        this.state.etag = undefined;
        this.state.last_modified_time = undefined;
        this.state.creation_time = undefined;
        this.state.in_progress_invalidation_batches = undefined;
        this.state.existing = false;
    }

    // ==================== COST ESTIMATION ====================

    /**
     * Get CloudWatch metrics for CloudFront distribution (last 30 days)
     */
    private getCloudFrontMetrics(): {
        totalRequests: number;
        bytesDownloaded: number;
        bytesUploaded: number;
    } | null {
        // self, not this, in arrow functions here: on the Goja in Monk 4.0.3 a
        // method like this one hands its catch this instead of the error.
        const self = this;
        if (!this.state.distribution_id) return null;

        try {
            const endTime = new Date().toISOString();
            const startTime = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
            const period = 2592000; // 30 days

            const getMetric = (metricName: string, stat: string = 'Sum'): number => {
                // Build query string manually (URLSearchParams not available in MonkEC)
                const queryParams = [
                    'Action=GetMetricStatistics',
                    'Version=2010-08-01',
                    'Namespace=AWS%2FCloudFront',
                    `MetricName=${encodeURIComponent(metricName)}`,
                    `StartTime=${encodeURIComponent(startTime)}`,
                    `EndTime=${encodeURIComponent(endTime)}`,
                    `Period=${period.toString()}`,
                    `Statistics.member.1=${stat}`,
                    'Dimensions.member.1.Name=DistributionId',
                    `Dimensions.member.1.Value=${encodeURIComponent(self.state.distribution_id!)}`,
                    'Dimensions.member.2.Name=Region',
                    'Dimensions.member.2.Value=Global'
                ];

                const url = `https://monitoring.us-east-1.amazonaws.com/?${queryParams.join('&')}`;
                const response = aws.get(url, {
                    service: 'monitoring',
                    region: 'us-east-1'
                });

                if (response.statusCode === 200) {
                    const sumMatch = response.body.match(/<Sum>([\d.]+)<\/Sum>/);
                    return sumMatch ? parseFloat(sumMatch[1]) : 0;
                }
                return 0;
            };

            return {
                totalRequests: getMetric('Requests'),
                bytesDownloaded: getMetric('BytesDownloaded'),
                bytesUploaded: getMetric('BytesUploaded')
            };
        } catch (error) {
            return null;
        }
    }

    /**
     * Parse pricing response from AWS Price List API
     */
    private parsePricingResponse(responseBody: string): number {
        try {
            const data = JSON.parse(responseBody);
            if (!data.PriceList || data.PriceList.length === 0) {
                return 0;
            }

            // The highest price: tiered prices fall with volume, and the
            // first tier is what a small distribution pays.
            let highest = 0;
            for (const priceItem of data.PriceList) {
                const product = typeof priceItem === 'string' ? JSON.parse(priceItem) : priceItem;
                const terms = product.terms?.OnDemand;
                if (!terms) continue;

                for (const termKey of Object.keys(terms)) {
                    const priceDimensions = terms[termKey].priceDimensions;
                    for (const dimKey of Object.keys(priceDimensions)) {
                        const pricePerUnit = parseFloat(priceDimensions[dimKey].pricePerUnit?.USD || '0');
                        if (pricePerUnit > highest) {
                            highest = pricePerUnit;
                        }
                    }
                }
            }
            return highest;
        } catch (error) {
            cli.output(`Warning: Failed to parse pricing: ${(error as Error).message}`);
        }
        return 0;
    }

    /**
     * Extract the unitOfMeasure string from the price dimension that carries a
     * non-zero price in an AWS Price List API response body. Returns a lower-cased
     * string so callers can check for keywords like "10,000" or "million".
     *
     * The AWS Price List API stores pricing in two ways depending on the service:
     *   - Per individual unit: pricePerUnit = 0.0000010, unit = "per request"
     *   - Per bulk quantity:   pricePerUnit = 0.01,      unit = "per 10,000 requests"
     *
     * Reading the unit field prevents applying a bulk-quantity multiplier when the
     * API has already expressed the price at that scale.
     *
     * Iterates all PriceList items (not just PriceList[0]) and returns the unit from
     * the same dimension that has a non-zero price, ensuring the unit always matches
     * the price returned by parsePricingResponse for the same response body.
     */
    private parsePricingUnit(responseBody: string): string {
        try {
            const data = JSON.parse(responseBody);
            if (!data.PriceList || data.PriceList.length === 0) return '';
            for (const priceItem of data.PriceList) {
                const product = typeof priceItem === 'string' ? JSON.parse(priceItem) : priceItem;
                const terms = product.terms?.OnDemand;
                if (!terms) continue;
                for (const termKey of Object.keys(terms)) {
                    const priceDimensions = terms[termKey].priceDimensions;
                    for (const dimKey of Object.keys(priceDimensions)) {
                        const dim = priceDimensions[dimKey];
                        const price = parseFloat(dim.pricePerUnit?.USD || '0');
                        if (price > 0) {
                            return (dim.unit || '').toLowerCase();
                        }
                    }
                }
            }
        } catch {
            // Ignore parse errors — caller will use the safe default (per-unit)
        }
        return '';
    }

    /**
     * Fetch CloudFront pricing from AWS Price List API
     */
    private fetchCloudFrontPricing(): {
        requestsPer10k: number;
        dataTransferPerGB: number;
        source: string;
    } {
        const pricingRegion = 'us-east-1';
        const url = `https://api.pricing.${pricingRegion}.amazonaws.com/`;

        // Data transfer out to viewers from US edge locations. Data transfer
        // products have fromLocation, not location; their first tier is the
        // highest price, which parsePricingResponse returns.
        const transferFilters = [
            { Type: 'TERM_MATCH', Field: 'serviceCode', Value: 'AmazonCloudFront' },
            { Type: 'TERM_MATCH', Field: 'fromLocation', Value: 'United States' },
            { Type: 'TERM_MATCH', Field: 'productFamily', Value: 'Data Transfer' },
            { Type: 'TERM_MATCH', Field: 'usagetype', Value: 'US-DataTransfer-Out-Bytes' }
        ];

        const transferResponse = aws.post(url, {
            service: 'pricing',
            region: pricingRegion,
            headers: {
                'Content-Type': 'application/x-amz-json-1.1',
                'X-Amz-Target': 'AWSPriceListService.GetProducts'
            },
            body: JSON.stringify({
                ServiceCode: 'AmazonCloudFront',
                Filters: transferFilters,
                MaxResults: 10
            })
        });

        if (transferResponse.statusCode !== 200) {
            throw new Error(`AWS Pricing API returned status ${transferResponse.statusCode} for CloudFront data transfer pricing`);
        }

        const dataTransferPerGB = this.parsePricingResponse(transferResponse.body);
        if (dataTransferPerGB <= 0) {
            throw new Error('Could not parse CloudFront data transfer pricing from AWS Price List API response');
        }

        // Fetch request pricing
        const requestFilters = [
            { Type: 'TERM_MATCH', Field: 'serviceCode', Value: 'AmazonCloudFront' },
            { Type: 'TERM_MATCH', Field: 'location', Value: 'United States' },
            { Type: 'TERM_MATCH', Field: 'productFamily', Value: 'Request' },
            { Type: 'TERM_MATCH', Field: 'usagetype', Value: 'US-Requests-Tier2-HTTPS' }
        ];

        const requestResponse = aws.post(url, {
            service: 'pricing',
            region: pricingRegion,
            headers: {
                'Content-Type': 'application/x-amz-json-1.1',
                'X-Amz-Target': 'AWSPriceListService.GetProducts'
            },
            body: JSON.stringify({
                ServiceCode: 'AmazonCloudFront',
                Filters: requestFilters,
                MaxResults: 10
            })
        });

        if (requestResponse.statusCode !== 200) {
            throw new Error(`AWS Pricing API returned status ${requestResponse.statusCode} for CloudFront request pricing`);
        }

        // The AWS Price List API returns pricePerUnit as the price for one unit.
        // The unitOfMeasure field tells us what "one unit" is:
        //   - "per request": pricePerUnit is per individual request → multiply by 10,000
        //   - "per 10,000 requests" (or similar): pricePerUnit is already per-10k → use as-is
        // Reading the unit prevents a 10,000× overcharge if AWS ever changes the scale.
        const requestPerUnit = this.parsePricingResponse(requestResponse.body);
        if (requestPerUnit <= 0) {
            throw new Error('Could not parse CloudFront request pricing from AWS Price List API response');
        }
        const requestUnit = this.parsePricingUnit(requestResponse.body);
        const per10kFactor = (requestUnit.includes('10,000') || requestUnit.includes('10000')) ? 1 : 10_000;
        const requestsPer10k = requestPerUnit * per10kFactor;

        return {
            requestsPer10k,
            dataTransferPerGB,
            source: 'AWS Price List API'
        };
    }

    /**
     * Fetch dedicated IP SSL pricing from AWS Price List API.
     */
    private fetchDedicatedIPSSLCost(): number {
        const pricingRegion = 'us-east-1';
        const url = `https://api.pricing.${pricingRegion}.amazonaws.com/`;

        const filters = [
            { Type: 'TERM_MATCH', Field: 'serviceCode', Value: 'AmazonCloudFront' },
            { Type: 'TERM_MATCH', Field: 'productFamily', Value: 'SSL Certificate Custom' }
        ];

        const response = aws.post(url, {
            service: 'pricing',
            region: pricingRegion,
            headers: {
                'Content-Type': 'application/x-amz-json-1.1',
                'X-Amz-Target': 'AWSPriceListService.GetProducts'
            },
            body: JSON.stringify({
                ServiceCode: 'AmazonCloudFront',
                Filters: filters,
                MaxResults: 10
            })
        });

        if (response.statusCode !== 200) {
            throw new Error(`AWS Pricing API returned status ${response.statusCode} for CloudFront SSL pricing`);
        }

        const rate = this.parsePricingResponse(response.body);
        if (rate <= 0) {
            throw new Error('Could not parse CloudFront dedicated IP SSL pricing from AWS Price List API response');
        }

        return rate;
    }

    /**
     * Get detailed cost estimate for the CloudFront distribution
     */
    @action("get-cost-estimate")
    getCostEstimate(): void {
        if (!this.state.distribution_id) {
            throw new Error("Distribution not created yet");
        }

        cli.output(`\n💰 Cost Estimate for CloudFront Distribution: ${this.state.distribution_id}`);
        cli.output(`${'='.repeat(60)}`);

        cli.output(`\n📊 Distribution Configuration:`);
        cli.output(`   Distribution ID: ${this.state.distribution_id}`);
        cli.output(`   Domain: ${this.state.domain_name || 'N/A'}`);
        cli.output(`   Status: ${this.state.distribution_status || 'N/A'}`);
        cli.output(`   Price Class: ${this.definition.price_class || 'PriceClass_All'}`);

        // Get pricing from AWS Price List API
        const pricing = this.fetchCloudFrontPricing();

        cli.output(`\n💵 Pricing (${pricing.source}):`);
        cli.output(`   HTTPS Requests: $${pricing.requestsPer10k.toFixed(4)} per 10,000`);
        cli.output(`   Data Transfer Out: $${pricing.dataTransferPerGB.toFixed(4)}/GB (first 10TB)`);

        const metrics = this.getCloudFrontMetrics();

        let totalMonthlyCost = 0;

        if (metrics) {
            const requestCost = (metrics.totalRequests / 10000) * pricing.requestsPer10k;
            const dataTransferGB = metrics.bytesDownloaded / (1024 * 1024 * 1024);
            const dataTransferCost = dataTransferGB * pricing.dataTransferPerGB;

            totalMonthlyCost = requestCost + dataTransferCost;

            cli.output(`\n📈 Usage (Last 30 Days from CloudWatch):`);
            cli.output(`   Total Requests: ${metrics.totalRequests.toLocaleString()}`);
            cli.output(`   Data Transfer Out: ${dataTransferGB.toFixed(2)} GB`);
            cli.output(`   Data Transfer In: ${(metrics.bytesUploaded / (1024 * 1024 * 1024)).toFixed(2)} GB`);

            cli.output(`\n💵 Cost Breakdown:`);
            cli.output(`   Request Costs: $${requestCost.toFixed(4)}`);
            cli.output(`   Data Transfer Out: $${dataTransferCost.toFixed(4)}`);
            cli.output(`   Data Transfer In: Free (always free to origin)`);
        } else {
            cli.output(`\n⚠️ CloudWatch metrics unavailable - usage costs not included`);
        }

        // SSL certificate cost
        if (this.definition.viewer_certificate?.acm_certificate_arn) {
            cli.output(`\n🔒 SSL Certificate: Free (ACM certificate)`);
        } else if (this.definition.viewer_certificate?.ssl_support_method === 'vip') {
            const sslCost = this.fetchDedicatedIPSSLCost();
            totalMonthlyCost += sslCost;
            cli.output(`\n🔒 Dedicated IP SSL: $${sslCost.toFixed(2)}/month (from AWS Price List API)`);
        }

        cli.output(`\n${'='.repeat(60)}`);
        cli.output(`💰 ESTIMATED MONTHLY COST: $${totalMonthlyCost.toFixed(2)}`);
        cli.output(`${'='.repeat(60)}`);

        cli.output(`\n📝 Notes:`);
        cli.output(`   - Pricing from ${pricing.source}`);
        cli.output(`   - Actual costs vary by geographic region of requests`);
        cli.output(`   - First 1TB/month free tier (not deducted above)`);
        cli.output(`   - Does not include: Lambda@Edge, Field-Level Encryption, Real-Time Logs`);
    }

    /**
     * Returns cost information in standardized format for Monk's billing system.
     */
    @action("costs")
    costs(): void {
        if (!this.state.distribution_id) {
            const result = {
                type: "aws-cloudfront-distribution",
                costs: { month: { amount: "0", currency: "USD" } }
            };
            cli.output(JSON.stringify(result));
            return;
        }

        try {
            const pricing = this.fetchCloudFrontPricing();
            let totalMonthlyCost = 0;
            const metrics = this.getCloudFrontMetrics();

            if (metrics) {
                const requestCost = (metrics.totalRequests / 10000) * pricing.requestsPer10k;
                const dataTransferGB = metrics.bytesDownloaded / (1024 * 1024 * 1024);
                const dataTransferCost = dataTransferGB * pricing.dataTransferPerGB;
                totalMonthlyCost = requestCost + dataTransferCost;
            }

            // Dedicated IP SSL
            if (this.definition.viewer_certificate?.ssl_support_method === 'vip') {
                totalMonthlyCost += this.fetchDedicatedIPSSLCost();
            }

            const result = {
                type: "aws-cloudfront-distribution",
                costs: { month: { amount: totalMonthlyCost.toFixed(2), currency: "USD" } }
            };
            cli.output(JSON.stringify(result));
        } catch (error) {
            const result = {
                type: "aws-cloudfront-distribution",
                costs: { month: { amount: "0", currency: "USD", error: (error as Error).message } }
            };
            cli.output(JSON.stringify(result));
        }
    }
}

/**
 * A map of tags as given: Monk keeps a definition's maps as a tree, so a
 * key with slashes comes back nested, and is joined up here.
 */
function flatTags(m: Record<string, any> | undefined, prefix = ""): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(m ?? {})) {
        const key = prefix ? `${prefix}/${k}` : k;
        if (v !== null && typeof v === "object" && !Array.isArray(v)) Object.assign(out, flatTags(v, key));
        else if (v !== undefined && v !== null) out[key] = String(v);
    }
    return out;
}
