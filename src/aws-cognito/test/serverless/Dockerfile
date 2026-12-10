# The container test function: the bundled handler on AWS's Node.js 20 base
# image, which has the AWS SDK.
FROM public.ecr.aws/lambda/nodejs:20
COPY dist/index.js ${LAMBDA_TASK_ROOT}/
CMD ["index.handler"]
