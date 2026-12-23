# Type for Fun: public site. S3 (files) + CloudFront (HTTPS, headers) + Lambda (logins, Top Ten) + DynamoDB.
# Stage 1: terraform apply                      -> site works at the cloudfront.net address; certificate requested
# Stage 2: add the DNS records from the outputs, then: terraform apply -var custom_domain_ready=true

terraform {
  required_version = ">= 1.6"
  required_providers {
    aws     = { source = "hashicorp/aws", version = "~> 5.80" }
    archive = { source = "hashicorp/archive", version = "~> 2.6" }
    random  = { source = "hashicorp/random", version = "~> 3.6" }
  }
}

provider "aws" {
  region = "us-east-1" # CloudFront certificates must live here; everything else is region-neutral at this size
  default_tags { tags = { project = "typeforfun" } }
}

variable "domain" {
  description = "Public address of the site"
  type        = string
  default     = "typeforfun.website-factory.net"
}
variable "custom_domain_ready" {
  description = "Set true once the certificate validation record exists in DNS: attaches the domain to CloudFront"
  type        = bool
  default     = false
}
variable "alert_email" {
  description = "Where the $1 budget alarm is sent. Empty = no budget alarm."
  type        = string
  default     = ""
}

data "aws_caller_identity" "me" {}
locals { name = "typeforfun" }

# ---------- files
resource "aws_s3_bucket" "site" {
  bucket = "${local.name}-site-${data.aws_caller_identity.me.account_id}"
}
resource "aws_s3_bucket_public_access_block" "site" {
  bucket                  = aws_s3_bucket.site.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}
resource "aws_cloudfront_origin_access_control" "site" {
  name                              = "${local.name}-s3"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}
resource "aws_s3_bucket_policy" "site" { # only this CloudFront distribution may read the bucket
  bucket = aws_s3_bucket.site.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "cloudfront.amazonaws.com" }
      Action    = "s3:GetObject"
      Resource  = "${aws_s3_bucket.site.arn}/*"
      Condition = { StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.site.arn } }
    }]
  })
}

# ---------- data
resource "aws_dynamodb_table" "data" {
  name         = local.name
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"
  range_key    = "sk"
  attribute {
    name = "pk"
    type = "S"
  }
  attribute {
    name = "sk"
    type = "S"
  }
  attribute {
    name = "gpk"
    type = "S"
  }
  attribute {
    name = "gsk"
    type = "S"
  }
  global_secondary_index { # a player's own results, best first
    name            = "player"
    hash_key        = "gpk"
    range_key       = "gsk"
    projection_type = "ALL"
  }
  ttl {
    attribute_name = "ttl"
    enabled        = true
  }
  point_in_time_recovery { enabled = true }
}

# ---------- logins and scores
resource "random_password" "origin_secret" {
  length  = 48
  special = false
}
data "archive_file" "api" {
  type        = "zip"
  output_path = "${path.module}/.build/api.zip"
  source {
    content  = file("${path.module}/lambda/handler.py")
    filename = "handler.py"
  }
  source {
    content  = file("${path.module}/../scores.py")
    filename = "scores.py"
  }
}
resource "aws_iam_role" "api" {
  name = "${local.name}-api"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "lambda.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}
resource "aws_iam_role_policy" "api" {
  role = aws_iam_role.api.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:Query"],
      Resource = [aws_dynamodb_table.data.arn, "${aws_dynamodb_table.data.arn}/index/*"] },
      { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.api.arn}:*" },
    ]
  })
}
resource "aws_cloudwatch_log_group" "api" {
  name              = "/aws/lambda/${local.name}-api"
  retention_in_days = 14
}
resource "aws_lambda_function" "api" {
  function_name    = "${local.name}-api"
  role             = aws_iam_role.api.arn
  runtime          = "python3.12"
  handler          = "handler.handler"
  filename         = data.archive_file.api.output_path
  source_code_hash = data.archive_file.api.output_base64sha256
  memory_size      = 512 # the password hash needs ~32 MB and benefits from the faster CPU share
  timeout          = 10
  environment {
    variables = {
      TABLE         = aws_dynamodb_table.data.name
      ORIGIN_SECRET = random_password.origin_secret.result
      SITE_HOST     = var.domain
    }
  }
  depends_on = [aws_cloudwatch_log_group.api]
}
resource "aws_lambda_function_url" "api" { # reachable only with the secret header CloudFront adds
  function_name      = aws_lambda_function.api.function_name
  authorization_type = "NONE"
}

# A function URL with no IAM auth still needs these two grants; the secret header is what actually guards it.
resource "aws_lambda_permission" "url" {
  statement_id           = "FunctionUrlPublic"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.api.function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}
resource "aws_lambda_permission" "url_invoke" {
  statement_id  = "FunctionUrlInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.api.function_name
  principal     = "*"
}

# ---------- certificate for the custom domain (validated through DNS, which is at Cloudflare)
resource "aws_acm_certificate" "site" {
  domain_name       = var.domain
  validation_method = "DNS"
  lifecycle { create_before_destroy = true }
}
resource "aws_acm_certificate_validation" "site" {
  count           = var.custom_domain_ready ? 1 : 0
  certificate_arn = aws_acm_certificate.site.arn
}

# ---------- the public address
resource "aws_cloudfront_response_headers_policy" "site" {
  name = "${local.name}-headers"
  custom_headers_config { # the game needs SharedArrayBuffer, which browsers only allow on isolated pages
    items {
      header   = "Cross-Origin-Opener-Policy"
      value    = "same-origin"
      override = true
    }
    items {
      header   = "Cross-Origin-Embedder-Policy"
      value    = "require-corp"
      override = true
    }
  }
  security_headers_config {
    content_type_options { override = true }
    referrer_policy {
      referrer_policy = "no-referrer"
      override        = true
    }
    strict_transport_security {
      access_control_max_age_sec = 31536000
      override                   = true
    }
  }
}
resource "aws_cloudfront_origin_request_policy" "api" {
  name = "${local.name}-api"
  cookies_config { cookie_behavior = "all" }
  query_strings_config { query_string_behavior = "all" }
  headers_config {
    header_behavior = "whitelist"
    headers { items = ["Origin", "Content-Type", "CloudFront-Viewer-Address"] }
  }
}
# Visitor statistics go to PostHog through the site's own address (/t/...), so the isolated page and tracker blockers don't stop them.
data "aws_cloudfront_origin_request_policy" "no_host" { name = "Managed-AllViewerExceptHostHeader" }
resource "aws_cloudfront_function" "strip_t" {
  name    = "${local.name}-strip-t"
  runtime = "cloudfront-js-2.0"
  code    = "function handler(event) { var r = event.request; r.uri = r.uri.replace(/^\\/t/, '') || '/'; return r; }"
}
data "aws_cloudfront_cache_policy" "optimized" { name = "Managed-CachingOptimized" }
data "aws_cloudfront_cache_policy" "disabled" { name = "Managed-CachingDisabled" }

resource "aws_cloudfront_distribution" "site" {
  enabled             = true
  comment             = "Type for Fun"
  default_root_object = "index.html"
  price_class         = "PriceClass_100"
  http_version        = "http2and3"
  aliases             = var.custom_domain_ready ? [var.domain] : []

  origin {
    origin_id                = "files"
    domain_name              = aws_s3_bucket.site.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.site.id
  }
  origin {
    origin_id   = "api"
    domain_name = replace(replace(aws_lambda_function_url.api.function_url, "https://", ""), "/", "")
    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
    custom_header {
      name  = "X-Origin-Secret"
      value = random_password.origin_secret.result
    }
  }

  dynamic "origin" {
    for_each = { stats = "us.i.posthog.com", stats-assets = "us-assets.i.posthog.com" }
    content {
      origin_id   = origin.key
      domain_name = origin.value
      custom_origin_config {
        http_port              = 80
        https_port             = 443
        origin_protocol_policy = "https-only"
        origin_ssl_protocols   = ["TLSv1.2"]
      }
    }
  }
  dynamic "ordered_cache_behavior" { # listed first: /t/static/* must win over /t/*
    for_each = [["/t/static/*", "stats-assets", data.aws_cloudfront_cache_policy.optimized.id], ["/t/*", "stats", data.aws_cloudfront_cache_policy.disabled.id]]
    content {
      path_pattern               = ordered_cache_behavior.value[0]
      target_origin_id           = ordered_cache_behavior.value[1]
      viewer_protocol_policy     = "https-only"
      allowed_methods            = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
      cached_methods             = ["GET", "HEAD"]
      compress                   = true
      cache_policy_id            = ordered_cache_behavior.value[2]
      origin_request_policy_id   = data.aws_cloudfront_origin_request_policy.no_host.id
      response_headers_policy_id = aws_cloudfront_response_headers_policy.site.id
      function_association {
        event_type   = "viewer-request"
        function_arn = aws_cloudfront_function.strip_t.arn
      }
    }
  }

  default_cache_behavior {
    target_origin_id           = "files"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = data.aws_cloudfront_cache_policy.optimized.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.site.id
  }
  dynamic "ordered_cache_behavior" {
    for_each = ["/api/*", "/scores", "/scores/*"]
    content {
      path_pattern               = ordered_cache_behavior.value
      target_origin_id           = "api"
      viewer_protocol_policy     = "https-only"
      allowed_methods            = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
      cached_methods             = ["GET", "HEAD"]
      cache_policy_id            = data.aws_cloudfront_cache_policy.disabled.id
      origin_request_policy_id   = aws_cloudfront_origin_request_policy.api.id
      response_headers_policy_id = aws_cloudfront_response_headers_policy.site.id
    }
  }

  restrictions {
    geo_restriction { restriction_type = "none" }
  }
  viewer_certificate {
    cloudfront_default_certificate = var.custom_domain_ready ? null : true
    acm_certificate_arn            = var.custom_domain_ready ? aws_acm_certificate_validation.site[0].certificate_arn : null
    ssl_support_method             = var.custom_domain_ready ? "sni-only" : null
    minimum_protocol_version       = var.custom_domain_ready ? "TLSv1.2_2021" : null
  }
}

# ---------- cost guard
resource "aws_budgets_budget" "guard" {
  count        = var.alert_email == "" ? 0 : 1
  name         = "${local.name}-1-dollar"
  budget_type  = "COST"
  limit_amount = "1"
  limit_unit   = "USD"
  time_unit    = "MONTHLY"
  cost_filter {
    name   = "TagKeyValue"
    values = ["user:project$typeforfun"]
  }
  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 80
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = [var.alert_email]
  }
}

output "bucket" { value = aws_s3_bucket.site.id }
output "distribution_id" { value = aws_cloudfront_distribution.site.id }
output "cloudfront_address" { value = "https://${aws_cloudfront_distribution.site.domain_name}/" }
output "dns_record_1_certificate_check" {
  description = "Add at Cloudflare as a CNAME, proxy OFF (DNS only)"
  value       = [for o in aws_acm_certificate.site.domain_validation_options : "${o.resource_record_name}  CNAME  ${o.resource_record_value}"]
}
output "dns_record_2_site" {
  description = "Add at Cloudflare as a CNAME, proxy OFF (DNS only)"
  value       = "${var.domain}  CNAME  ${aws_cloudfront_distribution.site.domain_name}"
}
